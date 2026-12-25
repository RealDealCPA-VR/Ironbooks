'use client';

import { Suspense, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import Link from 'next/link';
import { ClipboardList, Plus, ArrowRight, Percent, Pencil } from 'lucide-react';
import { previewSalesTotals } from '@/lib/salesLineMath';
import { estimateLineNumbers } from './estimateLines';
import {
  Button,
  Card,
  DateInput,
  EmptyState,
  Input,
  SearchInput,
  Select,
  Label,
  Badge,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  PageHeader,
  Spinner,
  ConfirmDialog,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { useFocusId, useNewParam } from '@/lib/useFocusParam';
import { todayISO } from '@/lib/dates';
import { usePreferences } from '@/lib/usePreferences';
import { confirmClassAssigned } from '@/lib/formPrefs';
import { recallNote, useSmartDefaults } from '@/lib/useSmartDefaults';
import { salesRowsFromRecall } from '@/lib/smartDefaults';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/format';
import { PricedLinesEditor, type PricedLineItem } from '@/components/PricedLinesEditor';
import NameField from '@/components/NameField';
import LoadFailed from '@/components/LoadFailed';
import {
  EMPTY_SHIPPING,
  FormSendButtons,
  ShippingSection,
  type ShippingState,
  shippingFromDoc,
  shippingPayload,
  useCreditLimitConfirm,
  useCustomerSalesDefaults,
  defaultShipToState,
} from '@/components/sales/SalesExtras';
import {
  DocNumberField,
  docNo,
  useDocNumber,
  useDuplicateNumberConfirm,
} from '@/components/sales/DocNumberField';
// cmdbar: forms accept a prefill from the Ctrl+K command bar.
import PrefillNotice from '@/components/PrefillNotice';
import { usePrefill } from '@/lib/commands/usePrefill';
import { TransactionNav, useAdjacentTransactions } from '@/components/TransactionNav';
import AttachmentPanel from '@/components/AttachmentPanel'; // J9 Doc Center
import MemorizeButton from '@/components/MemorizeButton';
import { VoidDeleteButtons, useCanVoidDelete, useVoidDelete } from '@/components/sales/VoidDeleteButtons';
// salesar (B8 / B9): Customer Message picker and the per-line Sales Tax Code column.
import { CustomerMessageField, customerTaxStatus, useCustomerMessages, useSalesTaxCodes } from '@/components/sales/FormLists';
import {
  type CustomerMessageEntry,
  type CustomerTaxStatus,
  type TaxCodeEntry,
  activeTaxItemId,
  customerMessagePayload,
  filledLineTaxCode,
  lineTaxPayload,
  taxItemChoices,
  taxItemLabel,
  withShownTaxable,
} from '@/lib/salesFormListsClient';
import { SaveAndNewButton } from '@/components/FormShortcuts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Estimate {
  id: string;
  estimateNumber: number;
  /** The number the user typed / sees (e.g. "Q-2026-17"). */
  refNumber?: string | null;
  shipTo?: Record<string, string> | null;
  customerId: string;
  date: string;
  expirationDate: string | null;
  status: string;
  subtotal: string;
  taxAmount: string;
  total: string;
  memo: string | null;
  convertedInvoiceId: string | null;
  /** Total billed via progress invoicing so far (invoice totals, tax included). */
  amountInvoiced: string;
  taxRateId?: string | null;
  toBePrinted?: boolean;
  toBeEmailed?: boolean;
  /** Customer Message list entry printed at the foot of the estimate. */
  customerMessageId?: string | null;
  /** The sales rep (Rep) and the customer's job (Project); both carry to the invoice. */
  salesRepId?: string | null;
  jobId?: string | null;
}

/** A sales rep or a job, as the Rep and Project pickers need them. */
interface RepChoice {
  id: string;
  name: string;
  isActive?: boolean | null;
}
interface JobChoice extends RepChoice {
  customerId: string | null;
}

interface EstimateDetailLine {
  id: string;
  itemId: string | null;
  description: string | null;
  quantity: string;
  rate: string;
  amount: string;
  taxable: boolean;
  /** The line's Sales Tax Code (null on lines saved before codes: shown by `taxable`). */
  salesTaxCodeId?: string | null;
  classId?: string | null;
  /** Progress invoicing: invoiced so far on this line (units, dollars before tax, percent). */
  qtyInvoiced?: string;
  amountInvoiced?: string;
  percentInvoiced?: string;
}

type ProgressMode = 'percent' | 'remaining' | 'lines';
type LineBillBy = 'percent' | 'quantity' | 'amount';

interface Customer {
  id: string;
  displayName: string;
}

interface TaxRate {
  id: string;
  name: string;
  rate: string; // fraction, e.g. "0.082500"
  /** false = made inactive (offered only on an estimate that already has it). */
  isActive?: boolean | null;
}

interface EstimateLineForm {
  /** The saved line this row edits (sent back so the line keeps its id and its invoice links). */
  id?: string;
  itemId: string;
  description: string;
  quantity: string;
  rate: string;
  taxable: boolean;
  /** The line's Sales Tax Code ('' = the standard code for `taxable`). */
  salesTaxCodeId?: string;
  /** Advanced pricing: the user typed the rate (automatic prices leave it alone). */
  rateManual?: boolean;
  /** Class for the line; progress invoices carry it onto their lines. */
  classId?: string;
}

interface EstimateForm {
  customerId: string;
  date: string;
  expirationDate: string;
  taxRateId: string;
  memo: string;
  /** Customer Message list entry ('' = none). */
  customerMessageId: string;
  /** Sales rep and job ('' = none). */
  salesRepId: string;
  jobId: string;
  lines: EstimateLineForm[];
}

const EMPTY_LINE: EstimateLineForm = {
  itemId: '',
  description: '',
  quantity: '1',
  rate: '',
  taxable: true,
};

const today = () => todayISO();

const EMPTY_FORM: EstimateForm = {
  customerId: '',
  date: today(),
  expirationDate: '',
  taxRateId: '',
  memo: '',
  customerMessageId: '',
  salesRepId: '',
  jobId: '',
  lines: [{ ...EMPTY_LINE }],
};

// ---------------------------------------------------------------------------
// Status badge helper
// ---------------------------------------------------------------------------

function statusTone(status: string): 'neutral' | 'success' | 'warning' | 'danger' | 'info' {
  switch (status) {
    case 'draft': return 'neutral';
    case 'accepted': return 'success';
    case 'partial': return 'warning';
    case 'rejected': return 'danger';
    case 'closed': return 'info';
    case 'void': return 'danger';
    default: return 'neutral';
  }
}

function statusLabel(status: string): string {
  if (status === 'void') return 'VOID';
  return status.charAt(0).toUpperCase() + status.slice(1);
}

// ---------------------------------------------------------------------------
// New Estimate modal form
// ---------------------------------------------------------------------------

function EstimateFormBody({
  form,
  customers,
  onCustomerAdded,
  taxRates,
  items,
  classes,
  onChange,
  onLinesChange,
  recallText,
  taxCodes,
  customerTax,
  messages,
  onItemAdded,
  salesReps = [],
  jobs = [],
}: {
  form: EstimateForm;
  customers: Customer[];
  onCustomerAdded: (customer: Customer) => void;
  /** Sales Rep list and Job list, for the Rep and Project pickers. */
  salesReps?: RepChoice[];
  jobs?: JobChoice[];
  taxRates: TaxRate[];
  items: PricedLineItem[];
  /** Quick Add put a new item on the Item List. */
  onItemAdded: (item: PricedLineItem) => void;
  classes: Array<{ id: string; name: string }>;
  onChange: (field: keyof EstimateForm, value: string) => void;
  onLinesChange: (lines: EstimateLineForm[]) => void;
  /** Smart defaults: what was filled in from the customer's last estimate. */
  recallText?: string;
  /** Sales Tax Code list (B9) and the customer's tax status. */
  taxCodes: TaxCodeEntry[];
  customerTax: CustomerTaxStatus | null;
  /** Customer Message list (B8). */
  messages: CustomerMessageEntry[];
}) {
  // Mirror the service/invoice math (item-type aware): tax applies to taxable lines only (each
  // line's Sales Tax Code decides; a non-taxable customer is taxed nothing), discount items
  // subtract, subtotal items add nothing.
  const selectedRate = taxRates.find((t) => t.id === form.taxRateId);
  const { salesTaxEnabled: salesTaxOn, classTrackingEnabled: classTrackingOn } = usePreferences().company;
  const {
    subtotal,
    tax: taxAmount,
    total,
  } = previewSalesTotals(
    withShownTaxable(
      form.lines.map((l) => ({ ...l, itemType: items.find((i) => i.id === l.itemId)?.type ?? null })),
      taxCodes,
      customerTax,
    ),
    selectedRate ? parseFloat(selectedRate.rate) || 0 : 0,
  );
  // The customer's own jobs and jobs of no customer, as on the invoice (active ones, plus the
  // saved job if it was made inactive since).
  const customerJobs = form.customerId
    ? jobs.filter((j) => (!j.customerId || j.customerId === form.customerId) && (j.isActive !== false || j.id === form.jobId))
    : [];

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="customerId">Customer *</Label>
          <NameField
            id="customerId"
            nameType="customer"
            value={form.customerId}
            choices={customers.map((c) => ({ id: c.id, label: c.displayName }))}
            placeholder="Select customer..."
            autoFocus
            onChange={(next) => {
              onChange('customerId', next);
              // A job belongs to one customer: another customer's job would be refused on save.
              const job = jobs.find((j) => j.id === form.jobId);
              if (form.jobId && (!job || (job.customerId && job.customerId !== next))) onChange('jobId', '');
            }}
            onAdded={(created) => {
              onCustomerAdded({ id: created.id, displayName: created.label });
              return created.id;
            }}
          />
          {recallText && <p className="mt-1 text-xs text-electric" role="status">{recallText}</p>}
        </div>
        <div>
          <Label htmlFor="date">Date *</Label>
          <DateInput
            id="date"
            value={form.date}
            onChange={(e) => onChange('date', e.target.value)}
            required
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="expirationDate">Expiration Date</Label>
          <DateInput
            id="expirationDate"
            value={form.expirationDate}
            onChange={(e) => onChange('expirationDate', e.target.value)}
          />
        </div>
        {/* Hidden while "Charge sales tax" is off (QB removes tax from forms); an old document keeps its tax. */}
        {(salesTaxOn || form.taxRateId) && (<div>
          <Label htmlFor="est-taxrate">Sales Tax</Label>
          <Select
            id="est-taxrate"
            value={form.taxRateId}
            onChange={(e) => onChange('taxRateId', e.target.value)}
          >
            <option value="">No tax</option>
            {/* Active items, plus the estimate's own item if it has been made inactive since. */}
            {taxItemChoices(taxRates, form.taxRateId).map((t) => (
              <option key={t.id} value={t.id}>
                {taxItemLabel(t)}
              </option>
            ))}
          </Select>
        </div>)}
      </div>

      {/* Rep and Project (the template's fields), shown once there is something to pick or a
          saved value; both are copied to the invoice made from the estimate. */}
      {(salesReps.length > 0 || form.salesRepId || customerJobs.length > 0 || form.jobId) && (
        <div className="grid grid-cols-2 gap-3">
          {(salesReps.length > 0 || form.salesRepId) && (
            <div>
              <Label htmlFor="est-rep">Rep (optional)</Label>
              <Select id="est-rep" value={form.salesRepId} onChange={(e) => onChange('salesRepId', e.target.value)}>
                <option value="">No rep</option>
                {salesReps
                  .filter((r) => r.isActive !== false || r.id === form.salesRepId)
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
              </Select>
            </div>
          )}
          {(customerJobs.length > 0 || form.jobId) && (
            <div>
              <Label htmlFor="est-job">Project (optional)</Label>
              <Select id="est-job" value={form.jobId} onChange={(e) => onChange('jobId', e.target.value)}>
                <option value="">No job</option>
                {customerJobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>
      )}

      <div>
        <Label>Line Items *</Label>
        <PricedLinesEditor
          items={items}
          onItemAdded={onItemAdded}
          salesTaxOn={salesTaxOn}
          formName="estimate"
          lines={form.lines}
          onChange={onLinesChange}
          header={{ customerId: form.customerId || null, date: form.date }}
          // QB's per-line "Tax" column (Sales Tax Code) only while sales tax is on (or the estimate has a tax item).
          showTaxable={salesTaxOn || !!form.taxRateId}
          taxCodes={taxCodes}
          customerTax={customerTax}
          // Class pickers only while "Use class tracking" is on (or a line already has a class).
          classes={classTrackingOn || form.lines.some((l) => l.classId) ? classes : undefined}
        />

        <div className="flex flex-col items-end gap-0.5 mt-3 pt-3 border-t border-slate-100 text-sm">
          <span className="text-navy/60">Subtotal: {formatCurrency(subtotal)}</span>
          <span className="text-navy/60">
            Sales Tax{selectedRate ? ` (${(parseFloat(selectedRate.rate) * 100).toFixed(2)}%)` : ''}:{' '}
            {formatCurrency(taxAmount)}
          </span>
          <span className="font-bold text-navy">Total: {formatCurrency(total)}</span>
        </div>
      </div>

      {/* QB "Customer Message" under the lines: printed on the estimate. */}
      <CustomerMessageField
        id="est-message"
        value={form.customerMessageId}
        onChange={(id) => onChange('customerMessageId', id)}
        messages={messages}
      />

      <div>
        <Label htmlFor="memo">Memo</Label>
        <textarea
          id="memo"
          rows={2}
          placeholder="Optional note to customer..."
          value={form.memo}
          onChange={(e) => onChange('memo', e.target.value)}
          className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-navy outline-none focus:border-electric focus:ring-2 focus:ring-electric/30 placeholder:text-navy/30 resize-none"
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function EstimatesPage() {
  // useFocusId reads the URL (useSearchParams), which needs a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <EstimatesPageContent />
    </Suspense>
  );
}

function EstimatesPageContent() {
  const prefs = usePreferences();
  // Preferences > Jobs & Estimates 'Use progress invoicing' (the server refuses it when off).
  const progressOn = prefs.company.progressInvoicingEnabled;
  const [estimates, setEstimates] = useState<Estimate[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [taxRates, setTaxRates] = useState<TaxRate[]>([]);
  const [items, setItems] = useState<PricedLineItem[]>([]);
  const [classList, setClassList] = useState<Array<{ id: string; name: string }>>([]);
  const [salesReps, setSalesReps] = useState<RepChoice[]>([]);
  const [jobs, setJobs] = useState<JobChoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [customerMap, setCustomerMap] = useState<Map<string, string>>(new Map());

  // New estimate modal.
  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState<EstimateForm>({ ...EMPTY_FORM, lines: [{ ...EMPTY_LINE }] });
  const [addSaving, setAddSaving] = useState(false);
  /** wave2 sales (C1): the estimate being edited (null = new). */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingNumber, setEditingNumber] = useState<string | null>(null);
  /** Bumped each time an estimate (or a blank form) is loaded: the toolbar re-reads the form then. */
  const [loadCount, setLoadCount] = useState(0);
  const [sendFlags, setSendFlags] = useState<ShippingState>(EMPTY_SHIPPING);
  const creditLimit = useCreditLimitConfirm();
  // Estimate No. (pre-filled with the next number; editable; duplicate → confirm).
  const docNumber = useDocNumber('estimate', addOpen, editingId ? editingNumber : null);
  const dupConfirm = useDuplicateNumberConfirm();
  // Customer defaults: tax item and ship-to address (new estimates).
  const custDefaults = useCustomerSalesDefaults(addOpen ? addForm.customerId : null);
  // salesar: Sales Tax Code column (B9) and Customer Message (B8) lists.
  const taxCodes = useSalesTaxCodes(addOpen);
  const customerMessages = useCustomerMessages(addOpen);
  const customerTax = customerTaxStatus(custDefaults);
  /** Tax item recalled from the last estimate — wins over the customer's default tax item. */
  const recalledTaxRef = useRef<string | null>(null);
  useEffect(() => {
    if (!custDefaults || editingId) return;
    setAddForm((prev) => ({
      ...prev,
      // A new estimate never starts on a tax item that has been made inactive.
      taxRateId: custDefaults.taxable
        ? (activeTaxItemId(recalledTaxRef.current, taxRates) ??
          activeTaxItemId(custDefaults.taxRateId, taxRates) ??
          prev.taxRateId)
        : '',
    }));
    const st = defaultShipToState(custDefaults);
    if (st) setSendFlags((prev) => ({ ...prev, shipTo: st }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [custDefaults]);

  // Smart defaults (lib/useSmartDefaults.ts): default date + QB "Recall the last transaction for
  // a name" — a NEW estimate for this customer starts from their last one (items, rates, class,
  // tax item, memo). Typed lines are kept.
  const smart = useSmartDefaults('estimate');
  const [recallText, setRecallText] = useState('');
  const { recall } = smart;
  useEffect(() => {
    setRecallText('');
    recalledTaxRef.current = null;
    const customerId = addForm.customerId;
    if (!addOpen || editingId || !customerId) return;
    let live = true;
    void recall(customerId).then((d) => {
      if (!live || !d) return;
      const tax = activeTaxItemId(d.header.taxRateId, taxRates);
      if (tax) recalledTaxRef.current = tax;
      const m = d.header.memo;
      setAddForm((prev) => ({
        ...prev,
        taxRateId: tax ?? prev.taxRateId,
        memo: prev.memo || m || '',
        lines:
          d.lines.length > 0 && prev.lines.every((l) => !l.itemId && !l.description.trim() && !l.rate)
            ? salesRowsFromRecall(d.lines)
            : prev.lines,
      }));
      setRecallText(recallNote(d));
    });
    return () => {
      live = false;
    };
  }, [addOpen, editingId, addForm.customerId, recall]);

  // Convert confirm modal.
  const [convertTarget, setConvertTarget] = useState<Estimate | null>(null);
  const [converting, setConverting] = useState(false);

  // Row whose Accept/Reject/Draft PATCH is in flight (disables that row's status buttons).
  const [pendingStatusId, setPendingStatusId] = useState<string | null>(null);

  // Progress invoicing modal.
  const [progressTarget, setProgressTarget] = useState<Estimate | null>(null);
  const [progressLines, setProgressLines] = useState<EstimateDetailLine[]>([]);
  const [progressMode, setProgressMode] = useState<ProgressMode>('percent');
  const [progressPercent, setProgressPercent] = useState('');
  const [progressLineInputs, setProgressLineInputs] = useState<
    Record<string, { by: LineBillBy; value: string }>
  >({});
  const [progressSaving, setProgressSaving] = useState(false);
  // "More than 100% of the estimate" warning (QB warns, then lets you go ahead).
  const [overbillPending, setOverbillPending] = useState<{
    message: string;
    resolve: (ok: boolean) => void;
  } | null>(null);

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------

  const fetchEstimates = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await api.get<Estimate[]>('/api/estimates');
      setEstimates(data);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to load estimates';
      setLoadError(msg);
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchCustomers = useCallback(async () => {
    try {
      const data = await api.get<Customer[]>('/api/customers');
      setCustomers(data);
      setCustomerMap(new Map(data.map((c) => [c.id, c.displayName])));
    } catch {
      // Non-fatal; customers just won't populate the dropdown.
    }
  }, []);

  const fetchTaxRates = useCallback(async () => {
    try {
      // Inactive items too: an edited estimate still shows (and taxes at) its saved item.
      const data = await api.get<TaxRate[]>('/api/tax-rates?includeInactive=true');
      setTaxRates(data);
    } catch {
      // Non-fatal; the tax dropdown just won't populate.
    }
  }, []);

  useEffect(() => {
    fetchEstimates();
    fetchCustomers();
    fetchTaxRates();
    api
      .get<{ items: PricedLineItem[] }>('/api/items')
      .then((r) => setItems(r.items ?? []))
      .catch(() => {
        // Non-fatal; lines can still be typed without an item.
      });
    api
      .get<Array<{ id: string; name: string }>>('/api/classes')
      .then((r) => setClassList(Array.isArray(r) ? r : []))
      .catch(() => {
        // Non-fatal; lines just have no class picker.
      });
    api
      .get<RepChoice[]>('/api/sales-reps')
      .then((r) => setSalesReps(Array.isArray(r) ? r : []))
      .catch(() => {
        // Non-fatal (no right to the Sales Rep list): the Rep picker stays hidden.
      });
    api
      .get<JobChoice[]>('/api/jobs')
      .then((r) => setJobs(Array.isArray(r) ? r : []))
      .catch(() => {
        // Non-fatal: the Project picker stays hidden.
      });
  }, [fetchEstimates, fetchCustomers, fetchTaxRates]);

  // ---------------------------------------------------------------------------
  // New estimate
  // ---------------------------------------------------------------------------

  // cmdbar: "quote Acme 10 widgets" opens a NEW estimate filled in for the user to save.
  const [prefillNote, setPrefillNote] = useState<string | null>(null);
  usePrefill('estimate', (p) => {
    openAddModal();
    setAddForm({
      ...EMPTY_FORM,
      customerId: p.customerId ?? '',
      // A date typed in the command is kept; otherwise the smart default date (as on a new form).
      date: p.date ?? smart.defaultDate(),
      memo: p.memo ?? '',
      lines: p.lines.length
        ? p.lines.map((l) => ({
            ...EMPTY_LINE,
            itemId: l.itemId ?? '',
            description: l.description ?? '',
            quantity: l.quantity ?? '1',
            rate: l.rate ?? '',
            // The item's Sales Tax Code unless the command said taxable / not (B9).
            ...filledLineTaxCode(l.itemId ? items.find((it) => it.id === l.itemId) : null, taxCodes, l.taxable),
            rateManual: !!l.rateFromUser,
          }))
        : [{ ...EMPTY_LINE }],
    });
    setPrefillNote(p.note ?? null);
  });

  function openAddModal() {
    setPrefillNote(null);
    // My Preferences > General "Default date": today, or the last estimate date entered this session.
    setAddForm({ ...EMPTY_FORM, date: smart.defaultDate(), lines: [{ ...EMPTY_LINE }] });
    setEditingId(null);
    setEditingNumber(null);
    setSendFlags(shippingFromDoc(null));
    setAddOpen(true);
    setLoadCount((n) => n + 1);
  }

  // Drill-downs (the transaction log, the Income Tracker) link here with ?focus=<id>.
  useFocusId(true, (id) => void openEditModal({ id } as Estimate));
  // Customers > Create Estimates opens a blank estimate (pre-filling ?customerId= when launched from a Center).
  useNewParam((params?: URLSearchParams) => {
    const cid = params?.get('customerId') ?? (typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('customerId') : null);
    openAddModal();
    if (cid) setAddForm((prev) => ({ ...prev, customerId: cid }));
  });

  /** Edit a saved estimate (allowed until it has been turned into an invoice). */
  async function openEditModal(estimate: Estimate) {
    try {
      const detail = await api.get<Estimate & { lines: EstimateDetailLine[] }>(`/api/estimates/${estimate.id}`);
      setAddForm({
        customerId: detail.customerId,
        date: detail.date.slice(0, 10),
        expirationDate: detail.expirationDate ? detail.expirationDate.slice(0, 10) : '',
        taxRateId: detail.taxRateId ?? '',
        memo: detail.memo ?? '',
        // The saved message shows even if it was made inactive since.
        customerMessageId: detail.customerMessageId ?? '',
        salesRepId: detail.salesRepId ?? '',
        jobId: detail.jobId ?? '',
        lines: detail.lines.map((l) => ({
          id: l.id,
          itemId: l.itemId ?? '',
          description: l.description ?? '',
          quantity: String(Number(l.quantity)),
          rate: String(Number(l.rate)),
          taxable: l.taxable,
          // Lines saved before codes have none: they show the standard code for `taxable`.
          salesTaxCodeId: l.salesTaxCodeId ?? '',
          rateManual: true,
          classId: l.classId ?? '',
        })),
      });
      setSendFlags(shippingFromDoc(detail));
      setEditingId(detail.id);
      setEditingNumber(docNo(detail.refNumber, detail.estimateNumber));
      setAddOpen(true);
      setLoadCount((n) => n + 1);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not open the estimate', 'danger');
    }
  }

  // QB Previous / Next: estimates in date and number order (Previous from a new one opens the latest).
  const nav = useAdjacentTransactions(estimates, editingId, (e) => e.date, (e) => e.estimateNumber);
  const editingEstimate = editingId ? estimates.find((e) => e.id === editingId) ?? null : null;
  // salesar: QB Edit > Void / Delete Estimate (Ctrl+D), with QB's confirmation.
  const canVoidDelete = useCanVoidDelete('estimate');
  const voidDelete = useVoidDelete('estimate', async (_what, id) => {
    if (id === editingId) setAddOpen(false);
    await fetchEstimates();
  });
  /** An estimate an invoice was made from (closed / partly billed) can't be voided or deleted. */
  const voidDeleteTarget = (e: Estimate) => ({ id: e.id, number: docNo(e.refNumber, e.estimateNumber), status: e.status });
  const estimateLocked = (e: Estimate) => e.status === 'closed' || e.status === 'partial' || Number(e.amountInvoiced) > 0;

  function handleFormChange(field: keyof EstimateForm, value: string) {
    setAddForm((prev) => ({ ...prev, [field]: value }));
  }

  /** Memorize (Ctrl+M): the body the form would POST, without the number (each entry gets the next). */
  function estimateTemplate(): Record<string, unknown> | string {
    if (!addForm.customerId) return 'Pick a customer before memorizing.';
    if (addForm.lines.length === 0 || addForm.lines.some((l) => !l.description.trim())) return 'Every line needs a description before memorizing.';
    const numbers = addForm.lines.map((l, i) => estimateLineNumbers(l, i + 1));
    const bad = numbers.find((x): x is { error: string } => 'error' in x);
    if (bad) return bad.error;
    return {
      ...shippingPayload(sendFlags, { shipToOnly: true }),
      customerId: addForm.customerId,
      date: addForm.date,
      expirationDate: addForm.expirationDate || null,
      taxRateId: addForm.taxRateId || null,
      memo: addForm.memo || null,
      customerMessageId: customerMessagePayload(addForm.customerMessageId),
      salesRepId: addForm.salesRepId || null,
      jobId: addForm.jobId || null,
      lines: addForm.lines.map((l, i) => ({
        itemId: l.itemId || null,
        description: l.description.trim(),
        ...(numbers[i] as { quantity: string; rate: string | number | null }),
        ...lineTaxPayload({ ...l, itemType: items.find((it) => it.id === l.itemId)?.type ?? null }, taxCodes, customerTax),
        classId: l.classId || null,
      })),
    };
  }

  async function handleCreate() {
    if (!addForm.customerId) {
      toast('Please select a customer', 'danger');
      return;
    }
    if (!addForm.date) {
      toast('Please enter a date', 'danger');
      return;
    }
    if (addForm.lines.some((l) => !l.description.trim())) {
      toast('All lines must have a description', 'danger');
      return;
    }
    // Quantities and rates as typed (estimateLineNumbers): 0 or text is refused, never saved as 1.
    const numbers = addForm.lines.map((l, i) => estimateLineNumbers(l, i + 1));
    const bad = numbers.find((x): x is { error: string } => 'error' in x);
    if (bad) {
      toast(bad.error, 'danger');
      return;
    }
    // Class tracking "Warn me when a transaction has no class": an estimate's classes are on its lines.
    if (!confirmClassAssigned(null, prefs, addForm.lines)) return;

    setAddSaving(true);
    try {
      const body = {
        ...shippingPayload(sendFlags, { shipToOnly: true }),
        refNumber: docNumber.payload,
        customerId: addForm.customerId,
        date: addForm.date,
        expirationDate: addForm.expirationDate || null,
        taxRateId: addForm.taxRateId || null,
        memo: addForm.memo || null,
        // null clears a saved message.
        customerMessageId: customerMessagePayload(addForm.customerMessageId),
        // Rep and Project (null clears a saved one); both carry to the invoice made from it.
        salesRepId: addForm.salesRepId || null,
        jobId: addForm.jobId || null,
        lines: addForm.lines.map((l, i) => ({
          ...(editingId && l.id ? { id: l.id } : {}),
          itemId: l.itemId || null,
          description: l.description.trim(),
          // Blank rate on an item line: the server prices it (advanced pricing).
          ...(numbers[i] as { quantity: string; rate: string | number | null }),
          // The line's Sales Tax Code (the server decides taxability from it).
          ...lineTaxPayload({ ...l, itemType: items.find((it) => it.id === l.itemId)?.type ?? null }, taxCodes, customerTax),
          classId: l.classId || null,
        })),
      };
      const saved = await dupConfirm.run((allowDuplicateNumber) =>
        editingId
          ? api.patch(`/api/estimates/${editingId}`, { ...body, allowDuplicateNumber })
          : api.post('/api/estimates', { ...body, allowDuplicateNumber }),
      );
      if (saved === undefined) return; // kept the form open to change the number
      if (!editingId) smart.rememberDate(addForm.date);
      if (editingId) {
        toast(`Estimate #${docNumber.payload ?? editingNumber} updated`, 'success');
      } else {
        const ref = (saved as { refNumber?: string | null } | null)?.refNumber;
        toast(ref ? `Estimate #${ref} created` : 'Estimate created', 'success');
      }
      setAddOpen(false);
      await fetchEstimates();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to create estimate', 'danger');
    } finally {
      setAddSaving(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Status update
  // ---------------------------------------------------------------------------

  async function handleStatusChange(estimate: Estimate, status: string) {
    setPendingStatusId(estimate.id);
    try {
      await api.patch(`/api/estimates/${estimate.id}`, { status });
      toast(`Estimate #${docNo(estimate.refNumber, estimate.estimateNumber)} marked ${status}`, 'success');
      await fetchEstimates();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to update status', 'danger');
    } finally {
      setPendingStatusId(null);
    }
  }

  // ---------------------------------------------------------------------------
  // Convert to invoice
  // ---------------------------------------------------------------------------

  async function handleConvert() {
    if (!convertTarget) return;
    setConverting(true);
    try {
      const done = await creditLimit.run((override) =>
        api.post(`/api/estimates/${convertTarget.id}`, { action: 'convert', overrideCreditLimit: override }),
      );
      if (done === undefined) return;
      toast(`Estimate #${docNo(convertTarget.refNumber, convertTarget.estimateNumber)} converted to invoice`, 'success');
      setConvertTarget(null);
      await fetchEstimates();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to convert estimate', 'danger');
    } finally {
      setConverting(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Progress invoicing
  // ---------------------------------------------------------------------------

  async function openProgressModal(estimate: Estimate) {
    setProgressTarget(estimate);
    setProgressMode('percent');
    setProgressPercent('');
    setProgressLineInputs({});
    setProgressLines([]);
    try {
      const detail = await api.get<Estimate & { lines: EstimateDetailLine[] }>(
        `/api/estimates/${estimate.id}`,
      );
      setProgressLines(detail.lines ?? []);
    } catch {
      // Per-line mode just won't have rows; percent mode still works.
    }
  }

  async function handleProgressInvoice() {
    if (!progressTarget) return;

    const payload: Record<string, unknown> = { action: 'progress' };
    if (progressMode === 'percent') {
      const pct = parseFloat(progressPercent);
      if (!pct || pct <= 0 || pct > 100) {
        toast('Enter a percentage between 0 and 100', 'danger');
        return;
      }
      payload.percent = progressPercent;
    } else if (progressMode === 'remaining') {
      payload.remaining = true;
    } else {
      const lines = Object.entries(progressLineInputs)
        .filter(([, v]) => parseFloat(v.value) > 0)
        .map(([lineId, v]) => ({ lineId, [v.by]: v.value }));
      if (lines.length === 0) {
        toast('Enter a percentage, quantity or amount for at least one line', 'danger');
        return;
      }
      payload.lines = lines;
    }

    const post = (allowOverBilling: boolean) =>
      creditLimit.run((override) =>
        api.post(`/api/estimates/${progressTarget.id}`, {
          ...payload,
          overrideCreditLimit: override,
          allowOverBilling,
        }),
      );

    setProgressSaving(true);
    try {
      let done: unknown;
      try {
        done = await post(false);
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'PROGRESS_OVERBILL')) throw err;
        const ok = await new Promise<boolean>((resolve) =>
          setOverbillPending({ message: err.message, resolve }),
        );
        setOverbillPending(null);
        if (!ok) return;
        done = await post(true);
      }
      if (done === undefined) return;
      toast(
        `Progress invoice created for estimate #${docNo(progressTarget.refNumber, progressTarget.estimateNumber)}`,
        'success',
      );
      setProgressTarget(null);
      await fetchEstimates();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to create progress invoice', 'danger');
    } finally {
      setProgressSaving(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const visibleEstimates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return estimates.filter((e) => {
      if (statusFilter && e.status !== statusFilter) return false;
      if (!q) return true;
      const num = docNo(e.refNumber, e.estimateNumber).toLowerCase();
      const cust = (customerMap.get(e.customerId) ?? '').toLowerCase();
      return (
        num.includes(q) ||
        cust.includes(q) ||
        (e.memo ?? '').toLowerCase().includes(q) ||
        e.date.toLowerCase().includes(q)
      );
    });
  }, [estimates, search, statusFilter, customerMap]);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Estimates"
        icon={ClipboardList}
        action={
          <Button onClick={openAddModal}>
            <Plus className="h-4 w-4" />
            New Estimate
          </Button>
        }
      />

      {!loading && estimates.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3" data-filter-form="">
          <SearchInput
            id="estimates-search"
            aria-label="Search estimates"
            placeholder="Search by estimate #, customer, or memo…"
            value={search}
            onChange={setSearch}
          />
          <Select
            aria-label="Filter estimates by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="w-44 bg-white"
          >
            <option value="">All statuses ({estimates.length})</option>
            <option value="draft">Draft</option>
            <option value="accepted">Accepted</option>
            <option value="partial">Partial</option>
            <option value="rejected">Rejected</option>
            <option value="closed">Closed</option>
            <option value="void">Void</option>
          </Select>
          {(search || statusFilter) && (
            <span className="text-xs text-navy/50">
              Showing {visibleEstimates.length} of {estimates.length}
            </span>
          )}
        </div>
      )}

      <Card>
        {loading ? (
          <div className="flex items-center justify-center py-20 text-navy/40">
            <Spinner className="h-6 w-6" />
          </div>
        ) : loadError && estimates.length === 0 ? (
          <LoadFailed message={loadError} onRetry={() => void fetchEstimates()} retrying={loading} />
        ) : estimates.length === 0 ? (
          <EmptyState
            icon={ClipboardList}
            title="No estimates yet"
            message="Create your first quote to get started."
            action={
              <Button onClick={openAddModal}>
                <Plus className="h-4 w-4" /> New Estimate
              </Button>
            }
          />
        ) : visibleEstimates.length === 0 ? (
          <div className="py-12 text-center text-sm text-navy/50">
            No estimates match your filter.{' '}
            <button
              type="button"
              className="font-semibold text-electric hover:underline"
              onClick={() => {
                setSearch('');
                setStatusFilter('');
              }}
            >
              Reset
            </button>
          </div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>#</Th>
                <Th>Customer</Th>
                <Th>Date</Th>
                <Th>Expires</Th>
                <Th numeric>Total</Th>
                <Th numeric>Invoiced</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {visibleEstimates.map((e) => (
                <Tr key={e.id}>
                  <Td className="font-mono font-semibold text-navy">
                    {docNo(e.refNumber, e.estimateNumber)}
                  </Td>
                  <Td className="font-semibold text-navy">
                    {customerMap.get(e.customerId) ?? '—'}
                  </Td>
                  <Td className="text-navy/70">{formatDate(e.date)}</Td>
                  <Td className="text-navy/70">{formatDate(e.expirationDate)}</Td>
                  <Td numeric className="font-semibold text-navy">
                    {formatCurrency(e.total)}
                  </Td>
                  <Td numeric className="text-navy/70">
                    {Number(e.amountInvoiced) > 0 ? formatCurrency(e.amountInvoiced) : '-'}
                  </Td>
                  <Td>
                    <Badge tone={statusTone(e.status)}>{statusLabel(e.status)}</Badge>
                  </Td>
                  <Td className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      {/* Print (PDF) + Email; a voided estimate prints marked VOID and is not emailed */}
                      <FormSendButtons kind="estimate" id={e.id} canEmail={e.status !== 'void'} />
                      {e.status !== 'closed' && e.status !== 'partial' && e.status !== 'void' && (
                        <Button variant="ghost" size="sm" title="Edit estimate" aria-label="Edit estimate" onClick={() => openEditModal(e)}>
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      {/* Status transitions for non-closed, non-partial, non-void estimates */}
                      {e.status !== 'closed' && e.status !== 'partial' && e.status !== 'void' && (
                        <>
                          {e.status !== 'accepted' && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleStatusChange(e, 'accepted')}
                              disabled={pendingStatusId === e.id}
                              title="Mark accepted"
                            >
                              Accept
                            </Button>
                          )}
                          {e.status !== 'rejected' && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleStatusChange(e, 'rejected')}
                              disabled={pendingStatusId === e.id}
                              className="text-red-500 hover:bg-red-50"
                              title="Mark rejected"
                            >
                              Reject
                            </Button>
                          )}
                          {e.status !== 'draft' && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleStatusChange(e, 'draft')}
                              disabled={pendingStatusId === e.id}
                              title="Reset to draft"
                            >
                              Draft
                            </Button>
                          )}
                        </>
                      )}
                      {e.status !== 'closed' && e.status !== 'rejected' && e.status !== 'void' && (
                        <>
                          {progressOn && <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => openProgressModal(e)}
                            title="Bill part of this estimate (progress invoicing)"
                          >
                            <Percent className="h-3.5 w-3.5" />
                            Progress
                          </Button>}
                          {e.status !== 'partial' && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => setConvertTarget(e)}
                              title="Convert to invoice"
                            >
                              <ArrowRight className="h-3.5 w-3.5" />
                              Invoice
                            </Button>
                          )}
                        </>
                      )}
                      {e.status === 'closed' && e.convertedInvoiceId && (
                        <Link
                          href={`/invoices?focus=${e.convertedInvoiceId}`}
                          className="px-2 py-1 text-xs font-semibold text-electric hover:underline"
                          title="Open the linked invoice"
                        >
                          View Invoice
                        </Link>
                      )}
                      {!estimateLocked(e) && (
                        <VoidDeleteButtons
                          compact
                          target={voidDeleteTarget(e)}
                          allowed={canVoidDelete}
                          canVoid={e.status !== 'void'}
                          request={voidDelete.request}
                        />
                      )}
                    </div>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* ---- New Estimate modal ---- */}
      <Modal
        size="lg"
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title={editingId ? `Edit Estimate #${editingNumber}` : 'New Estimate'}
        footer={
          <>
            <MemorizeButton
              docType="estimate"
              shortcut={addOpen}
              defaultName={customers.find((c) => c.id === addForm.customerId)?.displayName}
              getTemplate={estimateTemplate}
            />
            {editingEstimate && !estimateLocked(editingEstimate) && (
              <VoidDeleteButtons
                target={voidDeleteTarget(editingEstimate)}
                allowed={canVoidDelete}
                canVoid={editingEstimate.status !== 'void'}
                request={voidDelete.request}
              />
            )}
            <Button variant="secondary" onClick={() => setAddOpen(false)} disabled={addSaving}>
              Cancel
            </Button>
            <SaveAndNewButton disabled={addSaving} />
            <Button onClick={handleCreate} loading={addSaving}>
              Save &amp; Close
            </Button>
          </>
        }
      >
        <div className="mb-3" data-qb-tab-order="">
          <TransactionNav
            sourceRef={null}
            onPrevious={nav.prev ? () => void openEditModal(nav.prev!) : null}
            onNext={nav.next ? () => void openEditModal(nav.next!) : null}
            onRevert={() => (editingEstimate ? void openEditModal(editingEstimate) : openAddModal())}
            loadKey={`${loadCount}:${editingId ?? 'new'}`}
          />
        </div>
        {!editingId && prefillNote && (
          <div className="mb-3">
            <PrefillNotice note={prefillNote} />
          </div>
        )}
        <div className="mb-4 grid grid-cols-2 gap-3">
          <DocNumberField id="est-number" label="Estimate No." value={docNumber.value} onChange={docNumber.setValue} />
        </div>
        <EstimateFormBody
          form={addForm}
          customers={customers}
          onCustomerAdded={(c) => {
            setCustomers((prev) => (prev.some((x) => x.id === c.id) ? prev : [...prev, c]));
            setCustomerMap((prev) => new Map(prev).set(c.id, c.displayName));
          }}
          taxRates={taxRates}
          items={items}
          onItemAdded={(it) => setItems((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]))}
          classes={classList}
          onChange={handleFormChange}
          onLinesChange={(lines) => setAddForm((prev) => ({ ...prev, lines }))}
          recallText={editingId ? '' : recallText}
          taxCodes={taxCodes}
          customerTax={customerTax}
          messages={customerMessages}
          salesReps={salesReps}
          jobs={jobs}
        />
        <div className="mt-4">
          <ShippingSection
            value={sendFlags}
            onChange={setSendFlags}
            shipToOnly
            shipTos={custDefaults?.shipTos}
            idPrefix="est"
          />
        </div>
        <AttachmentPanel className="mt-4" entityType="estimate" entityId={editingId} />
        {dupConfirm.dialog}
      </Modal>

      {/* ---- Progress Invoice modal ---- */}
      <Modal
        open={!!progressTarget}
        onClose={() => setProgressTarget(null)}
        title={`Progress Invoice — Estimate #${docNo(progressTarget?.refNumber, progressTarget?.estimateNumber ?? '')}`}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setProgressTarget(null)}
              disabled={progressSaving}
            >
              Cancel
            </Button>
            <Button onClick={handleProgressInvoice} loading={progressSaving}>
              Create Progress Invoice
            </Button>
          </>
        }
      >
        {progressTarget && (
          <div className="flex flex-col gap-4">
            {/* Remaining summary */}
            <div className="rounded-lg bg-navy/5 px-4 py-3 grid grid-cols-3 gap-2 text-sm">
              <div>
                <div className="text-xs text-navy/50">Estimate Total</div>
                <div className="font-semibold text-navy tabular-nums">
                  {formatCurrency(progressTarget.total)}
                </div>
              </div>
              <div>
                <div className="text-xs text-navy/50">Already Invoiced</div>
                <div className="font-semibold text-navy tabular-nums">
                  {formatCurrency(progressTarget.amountInvoiced)}
                </div>
              </div>
              <div>
                <div className="text-xs text-navy/50">Remaining</div>
                <div className="font-semibold text-electric tabular-nums">
                  {formatCurrency(
                    (Number(progressTarget.total) - Number(progressTarget.amountInvoiced)).toFixed(2),
                  )}
                </div>
              </div>
            </div>

            {/* Mode toggle — QB's three progress-invoicing choices */}
            <div className="flex rounded-lg border border-slate-200 overflow-hidden w-fit">
              {(
                [
                  ['percent', '% of entire estimate'],
                  ['remaining', 'Everything not billed yet'],
                  ['lines', 'Selected lines'],
                ] as Array<[ProgressMode, string]>
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setProgressMode(mode)}
                  className={`px-3 py-2 text-xs font-semibold transition-colors ${
                    progressMode === mode
                      ? 'bg-electric text-white'
                      : 'bg-white text-navy/60 hover:bg-slate-50'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {progressMode === 'percent' && (
              <div>
                <Label htmlFor="progress-pct">Percentage of the entire estimate *</Label>
                <Input
                  id="progress-pct"
                  type="number"
                  min="0.01"
                  max="100"
                  step="any"
                  placeholder="e.g. 50"
                  value={progressPercent}
                  onChange={(e) => setProgressPercent(e.target.value)}
                />
                <p className="mt-1 text-xs text-navy/50">
                  Every line is billed at this percentage of its quantity and amount. Sales tax is
                  added on the invoice for taxable lines.
                </p>
              </div>
            )}

            {progressMode === 'remaining' && (
              <p className="text-sm text-navy/70">
                Bills whatever has not been invoiced yet on every line of the estimate.
              </p>
            )}

            {progressMode !== 'percent' || progressLines.length > 0 ? (
              <div>
                <Label>{progressMode === 'lines' ? 'What to bill on each line' : 'Estimate lines'}</Label>
                <div className="rounded-lg border border-slate-200 divide-y divide-slate-100">
                  {progressLines.length === 0 ? (
                    <div className="flex items-center gap-2 p-3 text-xs text-navy/40">
                      <Spinner className="h-4 w-4" /> Loading estimate lines…
                    </div>
                  ) : (
                    progressLines.map((l) => {
                      const input = progressLineInputs[l.id] ?? { by: 'percent' as LineBillBy, value: '' };
                      return (
                        <div key={l.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                          <span className="flex-1 min-w-0 truncate text-navy/80">
                            {l.description ?? 'Line'}
                            <span className="text-navy/40">
                              {' '}
                              ({Number(l.quantity)} × {formatCurrency(l.rate)} = {formatCurrency(l.amount)}
                              {l.taxable ? ', taxable' : ''}; billed {Number(l.percentInvoiced ?? 0)}%)
                            </span>
                          </span>
                          {progressMode === 'lines' && (
                            <>
                              <Select
                                value={input.by}
                                onChange={(ev) =>
                                  setProgressLineInputs((prev) => ({
                                    ...prev,
                                    [l.id]: { by: ev.target.value as LineBillBy, value: input.value },
                                  }))
                                }
                                className="w-28"
                                aria-label={`Bill ${l.description ?? 'line'} by`}
                              >
                                <option value="percent">Percent</option>
                                <option value="quantity">Quantity</option>
                                <option value="amount">Amount</option>
                              </Select>
                              <Input
                                type="number"
                                min="0"
                                step="any"
                                placeholder="0"
                                value={input.value}
                                onChange={(ev) =>
                                  setProgressLineInputs((prev) => ({
                                    ...prev,
                                    [l.id]: { by: input.by, value: ev.target.value },
                                  }))
                                }
                                className="w-24"
                                aria-label={`How much of ${l.description ?? 'line'} to bill`}
                              />
                            </>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            ) : null}

            <p className="text-xs text-navy/50">
              The invoice uses the estimate's items, rates and quantities, so stock and cost of
              goods follow the units billed. It is posted to A/R and linked to this estimate, which
              stays open until every line has been invoiced. Voiding the invoice puts the amount
              back on the estimate.
            </p>
          </div>
        )}
      </Modal>

      {/* ---- Convert confirm modal ---- */}
      <Modal
        open={!!convertTarget}
        onClose={() => setConvertTarget(null)}
        title="Convert to Invoice"
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setConvertTarget(null)}
              disabled={converting}
            >
              Cancel
            </Button>
            <Button onClick={handleConvert} loading={converting}>
              Convert to Invoice
            </Button>
          </>
        }
      >
        <p className="text-navy/70 text-sm">
          Convert{' '}
          <strong className="text-navy">
            #{docNo(convertTarget?.refNumber, convertTarget?.estimateNumber ?? '')}
          </strong>{' '}
          (
          <strong>{formatCurrency(convertTarget?.total ?? 0)}</strong>) into a posted invoice?
          This will debit Accounts Receivable and credit Sales Income. The estimate will be
          marked as closed.
        </p>
      </Modal>
      {creditLimit.dialog}
      {voidDelete.dialog}
      <ConfirmDialog
        open={!!overbillPending}
        title="More than the estimate"
        message={overbillPending?.message}
        confirmLabel="Bill anyway"
        onConfirm={() => overbillPending?.resolve(true)}
        onClose={() => overbillPending?.resolve(false)}
      />
    </main>
  );
}
