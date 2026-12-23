'use client';

/**
 * Review a receipt (receipt capture): the picture on the left, what was read from it on the
 * right, prefilled into a new expense, check, credit card charge or bill. Nothing is recorded
 * until the person checks the details and clicks Save; the receipt is then attached to the new
 * transaction (and leaves the inbox).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ArrowLeft, Link2, Plus, Receipt, RefreshCw, RotateCw, Split, Trash2 } from 'lucide-react';
import {
  AmountInput,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  DateInput,
  Input,
  Label,
  PageHeader,
  PageSkeleton,
  Select,
  toast,
  toastError,
} from '@/components/ui';
import { ReceiptStatusBadge, type ReceiptRow } from '@/components/ReceiptStatus';
import { api, ApiError } from '@/lib/client';
import { isBankAccount, isCreditCardAccount } from '@/lib/accountTypes';
import { PREFILL_SOURCE_LABEL } from '@/lib/aiClient';
import { formatCurrency, Money } from '@/lib/money';
import { canDo, useMe } from '@/lib/usePermissions';
import { usePreferences } from '@/lib/usePreferences';

type Kind = 'expense' | 'check' | 'credit_card' | 'bill';

interface PossibleDuplicate {
  txnType: 'expense' | 'bill' | 'receipt' | 'bank_transaction';
  txnId: string;
  date: string;
  amount: string;
  payee: string | null;
  bankAccountId?: string;
  exactFile?: boolean;
}

interface Suggestions {
  vendor: { vendorId: string; vendorName: string; score: number } | null;
  accountId: string | null;
  accountSource: 'vendor-default' | 'last-used' | 'learned' | 'none';
  paymentAccountId: string | null;
  kind: Kind;
  /** Expenses / bills / open receipts / bank-feed rows matching this receipt. */
  possibleDuplicates?: PossibleDuplicate[];
}

interface ClassRow {
  id: string;
  name: string;
  isActive?: boolean;
}

interface CustomerRow {
  id: string;
  displayName: string;
  isActive?: boolean;
}

interface SplitLineDraft {
  accountId: string;
  amount: string;
  description: string;
  classId: string;
  customerId: string;
}

interface Vendor {
  id: string;
  displayName: string;
  isActive?: boolean;
}
interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
  isActive?: boolean;
}

const KINDS: { value: Kind; label: string; hint: string }[] = [
  { value: 'expense', label: 'Paid now (cash or debit card)', hint: 'Money already left a bank account.' },
  { value: 'credit_card', label: 'Credit card charge', hint: 'Paid with a company credit card.' },
  { value: 'check', label: 'Paid by check', hint: 'You wrote a check for it.' },
  { value: 'bill', label: 'Bill to pay later', hint: 'You owe it and will pay it later.' },
];

const NEW_VENDOR = '__new__';
const NO_VENDOR = '';

/** Fields read with low confidence get a "please check" note. */
function CheckNote({ confidence }: { confidence: number | undefined }) {
  if (confidence === undefined || confidence >= 0.75) return null;
  return (
    <Badge tone="warning" className="ml-2 align-middle">
      {confidence === 0 ? 'Not found' : 'Please check'}
    </Badge>
  );
}

export default function ReviewReceiptPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { me } = useMe();
  const prefs = usePreferences();
  const [receipt, setReceipt] = useState<ReceiptRow | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestions | null>(null);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [customers, setCustomers] = useState<CustomerRow[]>([]);
  const [nextReceiptId, setNextReceiptId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [initialized, setInitialized] = useState(false);

  // Image preview rotation (0 / 90 / 180 / 270)
  const [rotation, setRotation] = useState(0);
  // Prevent duplicate extract POSTs during the polling effect
  const extractStartedRef = useRef(false);

  // Form
  const [kind, setKind] = useState<Kind>('expense');
  const [vendorChoice, setVendorChoice] = useState<string>(NO_VENDOR);
  const [newName, setNewName] = useState('');
  const [addToList, setAddToList] = useState(true);
  const [date, setDate] = useState('');
  const [total, setTotal] = useState('');
  const [tax, setTax] = useState('');
  const [splitTax, setSplitTax] = useState(false);
  const [taxAccountId, setTaxAccountId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [classId, setClassId] = useState('');
  const [customerId, setCustomerId] = useState('');
  // Multi-line splits
  const [splitMode, setSplitMode] = useState(false);
  const [splitLines, setSplitLines] = useState<SplitLineDraft[]>([]);
  const [paymentAccountId, setPaymentAccountId] = useState('');
  const [reference, setReference] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [memo, setMemo] = useState('');
  const [saving, setSaving] = useState(false);
  const [attachingId, setAttachingId] = useState<string | null>(null);
  const [rereading, setRereading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ txnType: string; txnId: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api.get<{ receipt: ReceiptRow; suggestions: Suggestions | null }>(`/api/receipts/${id}`);
      setReceipt(d.receipt);
      setSuggestions(d.suggestions);
      return d;
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : 'Could not load this receipt.');
      return null;
    }
  }, [id]);

  useEffect(() => {
    extractStartedRef.current = false;
    setInitialized(false);
    setRotation(0);
    setSaved(null);
    load();
    api.get<Vendor[]>('/api/vendors').then((v) => setVendors(v.filter((x) => x.isActive !== false))).catch(() => setVendors([]));
    api.get<Account[]>('/api/accounts').then((a) => setAccounts(a.filter((x) => x.isActive !== false))).catch(() => setAccounts([]));
    api.get<ClassRow[]>('/api/classes').then((c) => setClasses(Array.isArray(c) ? c.filter((x) => x.isActive !== false) : [])).catch(() => setClasses([]));
    api.get<CustomerRow[]>('/api/customers').then((c) => setCustomers(Array.isArray(c) ? c.filter((x) => x.isActive !== false) : [])).catch(() => setCustomers([]));
    api
      .get<{ receipts: ReceiptRow[] }>('/api/receipts?status=open&limit=20')
      .then((res) => {
        const next = res.receipts.find((r) => r.id !== id);
        setNextReceiptId(next?.id ?? null);
      })
      .catch(() => setNextReceiptId(null));
  }, [load, id]);

  // Still being read: kick off extract once per receipt (guarded by ref) and poll until done.
  useEffect(() => {
    if (!receipt || (receipt.status !== 'pending' && receipt.status !== 'processing')) return;
    let cancelled = false;
    if (receipt.status === 'pending' && !extractStartedRef.current) {
      extractStartedRef.current = true;
      api
        .post(`/api/receipts/${id}/extract`, {})
        .then(() => {
          if (!cancelled) void load();
        })
        .catch(() => {
          extractStartedRef.current = false;
        });
    }
    const t = setTimeout(() => !cancelled && load(), 2000);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [receipt, id, load]);

  // Prefill the form once, when the receipt has been read. Leave date blank if unreadable so
  // users never accidentally post an old receipt on today's date!
  const applyPrefill = useCallback(
    (r: ReceiptRow, s: Suggestions | null) => {
      setKind(s?.kind ?? 'expense');
      if (s?.vendor) setVendorChoice(s.vendor.vendorId);
      else if (r.vendorName) {
        setVendorChoice(NEW_VENDOR);
        setNewName(r.vendorName);
      } else setVendorChoice(NO_VENDOR);
      setDate(r.date ?? '');
      setDueDate(r.dueDate ?? '');
      setTotal(r.total ?? '');
      setTax(r.tax ?? '');
      setSplitTax(false);
      setSplitMode(false);
      setSplitLines([]);
      setAccountId(s?.accountId ?? '');
      setPaymentAccountId(s?.paymentAccountId ?? '');
      setReference(r.reference ?? '');
      const memoParts: string[] = [];
      if (r.cardLast4) memoParts.push(`${r.cardBrand ?? 'Card'} ending ${r.cardLast4}`);
      if (r.tip) memoParts.push(`Includes tip ${formatCurrency(r.tip)}`);
      setMemo(memoParts.join(' · '));
    },
    [],
  );

  useEffect(() => {
    if (initialized || !receipt || receipt.status === 'pending' || receipt.status === 'processing') return;
    applyPrefill(receipt, suggestions);
    setInitialized(true);
  }, [receipt, suggestions, initialized, applyPrefill]);

  const payAccounts = useMemo(
    () => accounts.filter((a) => (kind === 'credit_card' ? isCreditCardAccount(a) : isBankAccount(a))),
    [accounts, kind],
  );
  // Keep the paying account compatible with the kind of transaction.
  useEffect(() => {
    if (paymentAccountId && !payAccounts.some((a) => a.id === paymentAccountId)) setPaymentAccountId('');
    if (!paymentAccountId && payAccounts.length === 1) setPaymentAccountId(payAccounts[0].id);
  }, [payAccounts, paymentAccountId]);

  const lineAccounts = useMemo(
    () =>
      accounts
        .filter((a) => !isBankAccount(a) && !isCreditCardAccount(a) && a.subtype !== 'accounts_payable' && a.subtype !== 'accounts_receivable' && a.subtype !== 'non_posting')
        .sort((a, b) => (a.type === 'expense' ? 0 : 1) - (b.type === 'expense' ? 0 : 1) || a.name.localeCompare(b.name)),
    [accounts],
  );

  const taxAmount = splitTax && tax ? tax : '';
  const netAmount = useMemo(() => {
    try {
      if (!total) return null;
      return Money.sub(total, taxAmount || '0').toFixed(2);
    } catch {
      return null;
    }
  }, [total, taxAmount]);

  async function rereadNow() {
    if (!receipt) return;
    setRereading(true);
    try {
      const d = await api.post<{ receipt: ReceiptRow }>(`/api/receipts/${id}/extract`, { force: true, version: receipt.version });
      const fresh = await load();
      if (fresh) applyPrefill(fresh.receipt, fresh.suggestions);
      toast(d.receipt.status === 'failed' ? 'Nothing could be read. Type the details.' : 'Read again.', 'info');
    } catch (err) {
      toastError(err, 'Could not read the receipt again.');
    } finally {
      setRereading(false);
    }
  }

  async function attachToExisting(dup: PossibleDuplicate) {
    if (!receipt || (dup.txnType !== 'expense' && dup.txnType !== 'bill')) return;
    setAttachingId(dup.txnId);
    try {
      const res = await api.post<{ txnType: string; txnId: string }>(`/api/receipts/${id}/attach`, {
        entityType: dup.txnType,
        entityId: dup.txnId,
        version: receipt.version,
      });
      setSaved(res);
      toast(`Receipt attached to existing ${dup.txnType}.`, 'success');
      void load();
    } catch (err) {
      toastError(err, 'Could not attach receipt to that transaction.');
    } finally {
      setAttachingId(null);
    }
  }

  function enableSplitMode() {
    setSplitMode(true);
    setSplitTax(false);
    setSplitLines([
      { accountId: accountId || '', amount: total || '', description: memo, classId, customerId },
      { accountId: '', amount: '', description: '', classId: '', customerId: '' },
    ]);
  }

  const splitSum = useMemo(() => {
    try {
      return splitLines.reduce((acc, l) => (l.amount.trim() ? acc.plus(Money.of(l.amount)) : acc), Money.zero());
    } catch {
      return null;
    }
  }, [splitLines]);

  async function save(allowDuplicateNumber = false) {
    if (!receipt) return;
    const isNew = vendorChoice === NEW_VENDOR;
    const name = newName.trim();
    if (kind === 'bill' && (vendorChoice === NO_VENDOR || (isNew && !name))) {
      toast('A bill needs a vendor. Pick one or type a new vendor name.', 'danger');
      return;
    }
    if (vendorChoice === NO_VENDOR || (isNew && !name)) {
      toast('Who did you pay? Pick a vendor or type a name.', 'danger');
      return;
    }
    if (!date) {
      toast('Enter the receipt date.', 'danger');
      return;
    }
    const cleanSplitLines = splitMode
      ? splitLines
          .filter((l) => l.accountId || l.amount.trim())
          .map((l) => ({
            accountId: l.accountId,
            amount: l.amount.trim(),
            description: l.description.trim() || null,
            classId: l.classId || null,
            customerId: l.customerId || null,
          }))
      : null;
    if (cleanSplitLines && cleanSplitLines.length < 1) {
      toast('Enter at least one split line.', 'danger');
      return;
    }
    const body = {
      version: receipt.version,
      kind,
      vendorId: !isNew ? vendorChoice : null,
      newVendorName: isNew && (addToList || kind === 'bill') ? name : null,
      payeeName: isNew && !(addToList || kind === 'bill') ? name : null,
      date,
      total,
      ...(cleanSplitLines
        ? { lines: cleanSplitLines }
        : {
            tax: taxAmount || null,
            taxAccountId: taxAmount ? taxAccountId || null : null,
            accountId,
          }),
      classId: classId || null,
      customerId: customerId || null,
      paymentAccountId: kind === 'bill' ? null : paymentAccountId || null,
      reference: reference.trim() || null,
      dueDate: kind === 'bill' && dueDate ? dueDate : null,
      memo: memo.trim() || null,
      allowDuplicateNumber,
    };
    setSaving(true);
    try {
      const res = await api.post<{ txnType: string; txnId: string }>(`/api/receipts/${id}/save`, body);
      setSaved(res);
      toast(kind === 'bill' ? 'Bill saved with the receipt attached.' : 'Saved with the receipt attached.', 'success');
      load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && (err.details as { duplicateNumber?: boolean } | undefined)?.duplicateNumber) {
        setDuplicate(err.message);
      } else {
        toastError(err, 'Could not save.');
        if (err instanceof ApiError && err.status === 409) load();
      }
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    try {
      await api.del(`/api/receipts/${id}`);
      toast('Receipt removed.', 'success');
      router.push('/receipts');
    } catch (err) {
      toastError(err, 'Could not remove the receipt.');
    }
  }

  if (loadError) {
    return (
      <div className="p-8 max-w-6xl mx-auto w-full">
        <PageHeader title="Review receipt" icon={Receipt} />
        <Card className="p-6 text-navy">
          <p>{loadError}</p>
          <Link href="/receipts" className="mt-3 inline-block font-semibold text-electric hover:underline">
            Back to receipts
          </Link>
        </Card>
      </div>
    );
  }
  if (!receipt) return <PageSkeleton rows={8} />;

  const fileUrl = `/api/attachments/${receipt.attachmentId}?inline=1`;
  const isImage = /^image\/(jpeg|png|webp|gif)$/i.test(receipt.mimeType ?? '');
  const isPdf = receipt.mimeType === 'application/pdf';
  const busy = receipt.status === 'pending' || receipt.status === 'processing';
  const conf = receipt.confidence ?? {};
  const canSave = canDo(me, kind === 'bill' ? 'vendors' : 'banking', 'create');
  const txnHref = (t: { txnType: string; txnId?: string }) =>
    t.txnType === 'bill'
      ? t.txnId
        ? `/bills?open=${t.txnId}`
        : '/bills'
      : t.txnId
        ? `/expenses?focus=${t.txnId}`
        : '/expenses';
  const done = receipt.status === 'saved' ? { txnType: receipt.txnType ?? 'expense', txnId: receipt.txnId ?? '' } : saved;

  return (
    <div className="p-8 max-w-6xl mx-auto w-full">
      <Link href="/receipts" className="mb-3 inline-flex items-center gap-1 text-sm font-semibold text-electric hover:underline">
        <ArrowLeft className="h-4 w-4" /> All receipts
      </Link>
      <PageHeader
        title="Review receipt"
        icon={Receipt}
        action={<ReceiptStatusBadge status={receipt.status} txnType={receipt.txnType} />}
      />

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="overflow-hidden p-0">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2 text-sm text-navy/60">
            <span className="truncate">{receipt.filename}</span>
            {isImage && (
              <button
                type="button"
                onClick={() => setRotation((r) => (r + 90) % 360)}
                className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-semibold text-navy/70 hover:bg-slate-100 hover:text-navy"
                title="Rotate image 90°"
              >
                <RotateCw className="h-3.5 w-3.5" /> Rotate
              </button>
            )}
          </div>
          {isImage ? (
            <div className="flex max-h-[75vh] items-center justify-center overflow-auto bg-slate-50 p-2">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={fileUrl}
                alt={`Receipt ${receipt.filename}`}
                className="max-h-[72vh] w-full object-contain transition-transform"
                style={rotation ? { transform: `rotate(${rotation}deg)` } : undefined}
              />
            </div>
          ) : isPdf ? (
            <iframe src={fileUrl} title={`Receipt ${receipt.filename}`} className="h-[75vh] w-full bg-slate-50" />
          ) : (
            <div className="p-6 text-sm text-navy/70">
              This picture can&apos;t be shown here.{' '}
              <a href={`/api/attachments/${receipt.attachmentId}`} className="font-semibold text-electric hover:underline">
                Download it
              </a>{' '}
              to look at it.
            </div>
          )}
        </Card>

        <div>
          {busy ? (
            <Card className="p-6 text-navy" aria-live="polite">
              <p className="font-semibold">Reading the receipt on this computer…</p>
              <p className="mt-1 text-sm text-navy/60">This usually takes a few seconds.</p>
            </Card>
          ) : done ? (
            <Card className="p-6 text-navy" aria-live="polite">
              <p className="font-semibold">Saved. The receipt is attached to the {done.txnType === 'bill' ? 'bill' : 'transaction'}.</p>
              <div className="mt-3 flex flex-wrap gap-3 text-sm">
                <Link href={txnHref(done)} className="font-semibold text-electric hover:underline">
                  {done.txnType === 'bill' ? 'Open Enter Bills' : 'Open Write Checks'}
                </Link>
                <Link
                  href={nextReceiptId ? `/receipts/${nextReceiptId}` : '/receipts'}
                  className="font-semibold text-electric hover:underline"
                >
                  {nextReceiptId ? 'Next receipt →' : 'Back to receipts'}
                </Link>
              </div>
            </Card>
          ) : (
            <Card className="p-6">
              {receipt.message && (
                <p role="status" className="mb-4 rounded-lg bg-gold/15 px-3 py-2 text-sm text-yellow-900">
                  {receipt.message}
                </p>
              )}
              {(suggestions?.possibleDuplicates?.length ?? 0) > 0 && (
                <div role="alert" className="mb-4 rounded-lg bg-gold/15 px-3 py-2 text-sm text-yellow-900">
                  <p className="font-semibold">Possible match already found:</p>
                  <ul className="mt-1 space-y-1.5">
                    {suggestions!.possibleDuplicates!.map((d) => (
                      <li key={`${d.txnType}-${d.txnId}`} className="flex flex-wrap items-center gap-2">
                        <span>
                          {d.txnType === 'bill'
                            ? 'Bill'
                            : d.txnType === 'expense'
                              ? 'Expense'
                              : d.txnType === 'bank_transaction'
                                ? 'Unreviewed bank feed'
                                : d.exactFile
                                  ? 'Duplicate receipt file'
                                  : 'Open receipt'}{' '}
                          {d.date}
                          {d.payee ? ` · ${d.payee}` : ''}
                          {d.amount && d.amount !== '0.00' ? ` · ${formatCurrency(d.amount)}` : ''}
                        </span>
                        {(d.txnType === 'expense' || d.txnType === 'bill') && (
                          <>
                            <Link href={txnHref(d)} className="font-semibold text-electric hover:underline">
                              Open
                            </Link>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              loading={attachingId === d.txnId}
                              onClick={() => void attachToExisting(d)}
                            >
                              <Link2 className="h-3.5 w-3.5" /> Attach to this {d.txnType}
                            </Button>
                          </>
                        )}
                        {d.txnType === 'bank_transaction' && (
                          <Link
                            href={d.bankAccountId ? `/bank-review?bankAccountId=${d.bankAccountId}` : '/bank-review'}
                            className="font-semibold text-electric hover:underline"
                          >
                            Review in Bank Feeds
                          </Link>
                        )}
                        {d.txnType === 'receipt' && (
                          <Link href={`/receipts/${d.txnId}`} className="font-semibold text-electric hover:underline">
                            Open receipt
                          </Link>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <form
                className="space-y-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  save();
                }}
              >
                <fieldset>
                  <legend className="mb-2 text-sm font-medium text-navy/70">What is this?</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {KINDS.map((k) => (
                      <label
                        key={k.value}
                        className={`cursor-pointer rounded-lg border px-3 py-2 text-sm ${
                          kind === k.value ? 'border-electric bg-electric/5' : 'border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <input
                          type="radio"
                          name="kind"
                          value={k.value}
                          checked={kind === k.value}
                          onChange={() => setKind(k.value)}
                          className="mr-2 accent-electric"
                        />
                        <span className="font-semibold text-navy">{k.label}</span>
                        <span className="block pl-5 text-xs text-navy/50">{k.hint}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                <div>
                  <Label htmlFor="vendor">
                    Paid to
                    <CheckNote confidence={suggestions?.vendor ? Math.max(conf.vendorName ?? 0, suggestions.vendor.score) : conf.vendorName} />
                  </Label>
                  <Select id="vendor" value={vendorChoice} onChange={(e) => setVendorChoice(e.target.value)} required>
                    <option value={NO_VENDOR}>Pick a vendor…</option>
                    <option value={NEW_VENDOR}>Someone not in my list…</option>
                    {vendors.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.displayName}
                      </option>
                    ))}
                  </Select>
                  {suggestions?.vendor && vendorChoice === suggestions.vendor.vendorId && receipt.vendorName && (
                    <p className="mt-1 text-xs text-navy/50">Matched &ldquo;{receipt.vendorName}&rdquo; on the receipt to this vendor.</p>
                  )}
                  {vendorChoice === NEW_VENDOR && (
                    <div className="mt-2 space-y-2">
                      <Label htmlFor="new-vendor" className="sr-only">
                        Name
                      </Label>
                      <Input id="new-vendor" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Store or company name" />
                      <label className="flex items-center gap-2 text-sm text-navy/70">
                        <input
                          type="checkbox"
                          checked={addToList || kind === 'bill'}
                          disabled={kind === 'bill'}
                          onChange={(e) => setAddToList(e.target.checked)}
                        />
                        Add to my vendor list{kind === 'bill' ? ' (needed for a bill)' : ''}
                      </label>
                    </div>
                  )}
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <Label htmlFor="date">
                      Date <CheckNote confidence={conf.date} />
                    </Label>
                    <DateInput id="date" value={date} onChange={(e) => setDate(e.target.value)} required />
                  </div>
                  <div>
                    <Label htmlFor="total">
                      Total paid <CheckNote confidence={conf.total} />
                    </Label>
                    <AmountInput id="total" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} required />
                  </div>
                </div>

                {(receipt.subtotal || receipt.tip || receipt.currency) && (
                  <div className="flex flex-wrap gap-3 text-xs text-navy/60">
                    {receipt.subtotal && <span>Subtotal: {formatCurrency(receipt.subtotal)}</span>}
                    {receipt.tax && <span>Tax: {formatCurrency(receipt.tax)}</span>}
                    {receipt.tip && <span>Tip: {formatCurrency(receipt.tip)}</span>}
                    {receipt.currency && <span>Currency: {receipt.currency}</span>}
                  </div>
                )}

                {!splitMode ? (
                  <div>
                    <div className="flex items-center justify-between">
                      <Label htmlFor="account">What was it for? (account)</Label>
                      <button
                        type="button"
                        onClick={enableSplitMode}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-electric hover:underline"
                      >
                        <Split className="h-3.5 w-3.5" /> Split across accounts
                      </button>
                    </div>
                    <Select id="account" value={accountId} onChange={(e) => setAccountId(e.target.value)} required>
                      <option value="">Pick an account…</option>
                      {lineAccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </Select>
                    {suggestions?.accountId && accountId === suggestions.accountId && suggestions.accountSource !== 'none' && (
                      <p className="mt-1 text-xs text-navy/50">Suggested {PREFILL_SOURCE_LABEL[suggestions.accountSource]}.</p>
                    )}
                  </div>
                ) : (
                  <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold text-navy">Split lines</span>
                      <button
                        type="button"
                        onClick={() => {
                          setSplitMode(false);
                          setSplitLines([]);
                        }}
                        className="text-xs font-semibold text-navy/60 hover:text-navy"
                      >
                        Use single account
                      </button>
                    </div>
                    {splitLines.map((line, idx) => (
                      <div key={idx} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                        <div className="sm:col-span-5">
                          <Select
                            aria-label={`Split line ${idx + 1} account`}
                            value={line.accountId}
                            onChange={(e) =>
                              setSplitLines((prev) =>
                                prev.map((x, i) => (i === idx ? { ...x, accountId: e.target.value } : x)),
                              )
                            }
                            required
                          >
                            <option value="">Account…</option>
                            {lineAccounts.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                              </option>
                            ))}
                          </Select>
                        </div>
                        <div className="sm:col-span-3">
                          <AmountInput
                            aria-label={`Split line ${idx + 1} amount`}
                            placeholder="0.00"
                            value={line.amount}
                            onChange={(e) =>
                              setSplitLines((prev) =>
                                prev.map((x, i) => (i === idx ? { ...x, amount: e.target.value } : x)),
                              )
                            }
                            required
                          />
                        </div>
                        <div className="sm:col-span-3">
                          <Input
                            aria-label={`Split line ${idx + 1} memo`}
                            placeholder="Line memo"
                            value={line.description}
                            onChange={(e) =>
                              setSplitLines((prev) =>
                                prev.map((x, i) => (i === idx ? { ...x, description: e.target.value } : x)),
                              )
                            }
                          />
                        </div>
                        <div className="sm:col-span-1 text-right">
                          {splitLines.length > 1 && (
                            <button
                              type="button"
                              aria-label={`Remove split line ${idx + 1}`}
                              onClick={() => setSplitLines((prev) => prev.filter((_, i) => i !== idx))}
                              className="text-red-500 hover:text-red-700"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
                      <button
                        type="button"
                        onClick={() =>
                          setSplitLines((prev) => [
                            ...prev,
                            { accountId: '', amount: '', description: '', classId: '', customerId: '' },
                          ])
                        }
                        className="inline-flex items-center gap-1 font-semibold text-electric hover:underline"
                      >
                        <Plus className="h-3.5 w-3.5" /> Add split line
                      </button>
                      {splitSum && total && (
                        <span className={splitSum.eq(Money.of(total || '0')) ? 'text-emerald-700 font-semibold' : 'text-red-600 font-semibold'}>
                          Split total: {formatCurrency(splitSum.toFixed(2))} / {formatCurrency(total)}
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {!splitMode && (
                  <div className="rounded-lg border border-slate-100 p-3">
                    <label className="flex items-center gap-2 text-sm text-navy/80">
                      <input type="checkbox" checked={splitTax} onChange={(e) => setSplitTax(e.target.checked)} />
                      Record the sales tax on its own line
                      {receipt.tax && <span className="text-navy/50">({formatCurrency(receipt.tax)} on the receipt)</span>}
                    </label>
                    {splitTax && (
                      <div className="mt-3 grid gap-4 sm:grid-cols-2">
                        <div>
                          <Label htmlFor="tax">
                            Sales tax <CheckNote confidence={conf.tax} />
                          </Label>
                          <AmountInput id="tax" inputMode="decimal" value={tax} onChange={(e) => setTax(e.target.value)} />
                        </div>
                        <div>
                          <Label htmlFor="tax-account">Tax account</Label>
                          <Select id="tax-account" value={taxAccountId} onChange={(e) => setTaxAccountId(e.target.value)} required={Boolean(taxAmount)}>
                            <option value="">Pick an account…</option>
                            {lineAccounts.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                              </option>
                            ))}
                          </Select>
                        </div>
                        {netAmount && (
                          <p className="sm:col-span-2 text-xs text-navy/50">
                            {formatCurrency(netAmount)} goes to the account above and {formatCurrency(taxAmount || '0')} to the tax account.
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {((classes.length > 0 && prefs.company.classTrackingEnabled) || customers.length > 0) && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    {classes.length > 0 && prefs.company.classTrackingEnabled && (
                      <div>
                        <Label htmlFor="receipt-class">Class (optional)</Label>
                        <Select id="receipt-class" value={classId} onChange={(e) => setClassId(e.target.value)}>
                          <option value="">None</option>
                          {classes.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}
                    {customers.length > 0 && (
                      <div>
                        <Label htmlFor="receipt-customer">Customer / Job (optional)</Label>
                        <Select id="receipt-customer" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                          <option value="">None</option>
                          {customers.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.displayName}
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}
                  </div>
                )}

                {kind !== 'bill' ? (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <Label htmlFor="paid-from">
                        {kind === 'credit_card' ? 'Credit card' : 'Paid from (bank account)'}
                        {receipt.cardLast4 && <span className="ml-1 text-navy/50">— card ending {receipt.cardLast4}</span>}
                      </Label>
                      <Select id="paid-from" value={paymentAccountId} onChange={(e) => setPaymentAccountId(e.target.value)} required>
                        <option value="">Pick an account…</option>
                        {payAccounts.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                      </Select>
                      {kind === 'credit_card' && payAccounts.length === 0 && (
                        <p className="mt-1 text-xs text-navy/50">
                          No credit card account yet. <Link href="/accounts" className="text-electric hover:underline">Add one</Link> in the Chart of Accounts.
                        </p>
                      )}
                    </div>
                    <div>
                      <Label htmlFor="reference">{kind === 'check' ? 'Check number (blank = next number)' : 'Receipt or slip number'}</Label>
                      <Input id="reference" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={60} />
                    </div>
                  </div>
                ) : (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <Label htmlFor="bill-no">Vendor&apos;s bill number</Label>
                      <Input id="bill-no" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={60} />
                    </div>
                    <div>
                      <Label htmlFor="due">Due date (blank = vendor&apos;s terms)</Label>
                      <DateInput id="due" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
                    </div>
                  </div>
                )}

                <div>
                  <Label htmlFor="memo">Note (optional)</Label>
                  <Input id="memo" value={memo} onChange={(e) => setMemo(e.target.value)} maxLength={1000} />
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2">
                  <Button type="submit" loading={saving} disabled={!canSave}>
                    Save {kind === 'bill' ? 'bill' : kind === 'check' ? 'check' : kind === 'credit_card' ? 'card charge' : 'expense'}
                  </Button>
                  {receipt.mimeType !== 'image/heic' && (
                    <Button type="button" variant="secondary" onClick={rereadNow} loading={rereading}>
                      <RefreshCw className="h-4 w-4" /> Read again
                    </Button>
                  )}
                  <Button type="button" variant="ghost" onClick={() => setConfirmDelete(true)} className="ml-auto text-red-600">
                    <Trash2 className="h-4 w-4" /> Remove
                  </Button>
                </div>
                {!canSave && (
                  <p className="text-xs text-navy/50">
                    Your role can&apos;t create {kind === 'bill' ? 'bills' : 'banking transactions'}. Ask your administrator.
                  </p>
                )}
              </form>

              {receipt.rawText && (
                <details className="mt-5 text-sm">
                  <summary className="cursor-pointer font-semibold text-navy/70">
                    Show the text that was read
                    {receipt.method && (
                      <span className="ml-1 font-normal text-navy/50">
                        ({receipt.method === 'pdf-text' ? 'from the PDF' : receipt.method === 'ocr' ? 'text recognition' : receipt.method === 'vision' ? 'your local AI model' : ''})
                      </span>
                    )}
                  </summary>
                  <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-navy/80">{receipt.rawText}</pre>
                </details>
              )}
            </Card>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        title="Remove this receipt?"
        message="The receipt will be deleted from the inbox. This can't be undone."
        confirmLabel="Remove"
        tone="danger"
        onConfirm={remove}
        onClose={() => setConfirmDelete(false)}
      />
      <ConfirmDialog
        open={Boolean(duplicate)}
        title="Number already used"
        message={`${duplicate ?? ''} Save anyway?`}
        confirmLabel="Save anyway"
        onConfirm={() => {
          setDuplicate(null);
          save(true);
        }}
        onClose={() => setDuplicate(null)}
      />
    </div>
  );
}
