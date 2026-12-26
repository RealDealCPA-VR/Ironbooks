'use client';

import { Suspense, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { createLatestGate } from '@/lib/latestRequest';
import { Eye, FileText, Plus, Trash2, PlusCircle, MinusCircle, Download, Mail, Package, Pencil, Printer, Send } from 'lucide-react';
import {
  AmountInput,
  Button,
  Card,
  ConfirmDialog,
  DateInput,
  DocNumberInput,
  EmptyState,
  Input,
  Select,
  useGridKeys,
  Label,
  Badge,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  PageHeader,
  Spinner,
  toast, toastError,
} from '@/components/ui';
import { Help } from '@/components/Help';
import { NameField } from '@/components/NameField';
import { ItemQuickAddModal, NewItemLink, NoItemsPrompt, type QuickAddedItem } from '@/components/ItemQuickAddModal';
import { api } from '@/lib/client';
import { memorizedInvoiceTemplate } from '@/lib/invoiceMemorize';
import { useOpenParam } from '@/lib/useOpenParam';
import { formatCurrency } from '@/lib/money';
import { billableCostTotal, invoiceFormTotals, type LiveBillables } from '@/lib/invoiceLineMath';
import { todayISO } from '@/lib/dates';
import { formatDate } from '@/lib/format';
import { useFocusId, useNewParam } from '@/lib/useFocusParam';
import { useReturnTarget } from '@/lib/useReturnTarget';
import SaveAndReturnButton from '@/components/SaveAndReturnButton';
import {
  BarcodeScanInput,
  InventoryLineFields,
  type InvDetail,
  type ScannedItem,
  invFromLine,
  inventoryLinePayload,
  useAdvancedInventory,
} from '@/components/inventory/AdvancedInventory';
import { usePriceQuotes, samePrice } from '@/lib/usePriceQuotes';
import { PriceSourceBadge } from '@/components/PriceSourceBadge';
import Link from 'next/link';
import {
  EMPTY_SHIPPING,
  ShippingSection,
  type ShippingState,
  shippingFromDoc,
  shippingPayload,
  useCreditLimitConfirm,
  useCustomerSalesDefaults,
  defaultShipToState,
  type FormTemplateOption,
  loadFormTemplates,
  TemplateSelect,
} from '@/components/sales/SalesExtras';
import { useDocNumber } from '@/components/sales/DocNumberField';
// wave2 prefs: Preferences-driven defaults/warnings, memorize (Ctrl+M), attachments
import { usePreferences } from '@/lib/usePreferences';
import { classWarningApplies, confirmTransactionDate } from '@/lib/formPrefs';
import { useErrorFixes, type FixContext } from '@/components/ErrorFixPanel';
import { FieldError, fieldA11y, focusFirstError } from '@/components/FieldError';
import { getPath, missingClassFixes, formLineUpdates, stickyFlags, type ErrorFix } from '@/lib/errorFixes';
import { collectErrors, dateMessage, hasErrors, requiredMessage, type FieldErrors } from '@/lib/fieldValidation';

/** Body sent to /api/invoices (fix patches address its paths, e.g. "refNumber", "lines.2.quantity"). */
type InvoiceBody = Record<string, unknown>;
/** Request flags a fix can set that have no field on the invoice form. */
const INVOICE_FIX_FLAGS = ['overrideCreditLimit', 'allowOverBilling', 'checkStock'] as const;
import { fetchDueDateForTerms, useTermsChoices, withCurrentTerms } from '@/lib/termsClient';
import { TransactionNav } from '@/components/TransactionNav';
import { canEditInvoice } from './listActions';
import MemorizeButton from '@/components/MemorizeButton';
import AttachmentPanel, { uploadFiles } from '@/components/AttachmentPanel';
// Drag a document onto a new invoice: attach it, and fill the invoice from it on request.
import DocumentDropZone, { type DocumentReading } from '@/components/DocumentDropZone';
import { matchTermsChoice } from '@/lib/documents/parse';
import { recallNote, useSmartDefaults } from '@/lib/useSmartDefaults';
import { type SmartLine, fillRecalledItems, invoiceFieldsFromRecall, lineClassOverride } from '@/lib/smartDefaults';
// cmdbar: forms accept a prefill from the Ctrl+K command bar.
import PrefillNotice from '@/components/PrefillNotice';
import { usePrefill } from '@/lib/commands/usePrefill';
import type { FormPrefill } from '@/lib/commands/prefill';
// salesar (B8 / B9): Customer Message picker and the per-line Sales Tax Code column.
import { CustomerMessageField, LineTaxCodeCell, customerTaxStatus, useCustomerMessages, useSalesTaxCodes } from '@/components/sales/FormLists';
import {
  activeTaxItemId,
  customerMessagePayload,
  filledLineTaxCode,
  itemLineTaxCode,
  lineTaxPayload,
  taxItemChoices,
  taxItemLabel,
  withShownTaxable,
} from '@/lib/salesFormListsClient';
import { SaveAndNewButton } from '@/components/FormShortcuts';
import EntryDetailModal from '@/components/EntryDetailModal';
import { EntryGuardrailsBanner } from '@/components/EntryGuardrailsBanner';
import { RowDropAttachTr } from '@/components/RowDropAttach';
import { useEntryGuardrails } from '@/lib/useEntryGuardrails';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Customer {
  id: string;
  displayName: string;
  terms?: string | null;
}

type ItemType =
  | 'service' | 'inventory' | 'non_inventory' | 'bundle'
  | 'other_charge' | 'discount' | 'subtotal' | 'payment' | 'sales_tax';

interface Item {
  id: string;
  name: string;
  type: ItemType;
  description: string | null;
  salesPrice: string | null;
  incomeAccountId?: string | null;
  taxable: boolean;
  /** salesar (B9): the item's Sales Tax Code (a picked item defaults the line to it). */
  salesTaxCodeId?: string | null;
  quantityOnHand: string | null;
  unitOfMeasure: string | null;
  trackingMode?: string | null;
}

interface BundleComponent {
  componentItemId: string;
  quantity: string;
  name: string;
  type: ItemType;
  description: string | null;
  salesPrice: string | null;
  taxable: boolean;
  unitOfMeasure: string | null;
}

interface TaxRate {
  id: string;
  name: string;
  rate: string; // fraction, e.g. "0.082500"
  /** false = made inactive (offered only on a document that already has it). */
  isActive?: boolean | null;
}

interface ClassRow {
  id: string;
  name: string;
}

interface Job {
  id: string;
  name: string;
  customerId: string | null;
}

type InvoiceStatus = 'draft' | 'open' | 'partial' | 'paid' | 'void';

interface Invoice {
  id: string;
  invoiceNumber: number;
  /** Alphanumeric number shown to users (e.g. "INV-1001"); null on very old rows. */
  refNumber?: string | null;
  customerId: string;
  date: string;
  dueDate: string | null;
  /** Payment terms (Terms list code/name) the due date was worked out from. */
  terms?: string | null;
  total: string;
  balanceDue: string;
  status: InvoiceStatus;
  /** wave2 sales: a customer-register statement charge (C5). */
  isStatementCharge?: boolean;
  toBePrinted?: boolean;
  toBeEmailed?: boolean;
}

/** Full invoice (GET /api/invoices/:id) used to prefill the edit modal. */
interface InvoiceDetail extends Invoice {
  taxRateId: string | null;
  /** The invoice's header Customer:Job. */
  jobId?: string | null;
  /** The rate this invoice was charged at (an edit keeping the same tax item keeps it). */
  taxRateValue?: string | null;
  classId: string | null;
  salesRepId?: string | null;
  discount: string;
  discountType: 'amount' | 'percent' | null;
  /** Retainage held back (contractors): percent of the total and the held amount. */
  retainagePercent?: string | null;
  retainageAmount?: string | null;
  currency: string | null;
  exchangeRate: string | null;
  memo: string | null;
  customFields: Record<string, string> | null;
  /** salesar (B8): Customer Message list entry printed at the foot of the invoice. */
  customerMessageId?: string | null;
  lines: Array<{
    id: string;
    itemId: string | null;
    accountId?: string | null;
    description: string | null;
    quantity: string;
    rate: string;
    taxable: boolean;
    /** salesar (B9): the line's Sales Tax Code (null on lines saved before codes: shown by `taxable`). */
    salesTaxCodeId?: string | null;
    /** The line's own tax item (imported / API invoices taxed in two jurisdictions). */
    taxRateId?: string | null;
    jobId: string | null;
    /** The line's class (stored as its own class, or the invoice's when it had none). */
    classId?: string | null;
    /** Progress invoicing: the estimate line this invoice line bills. */
    estimateLineId?: string | null;
    /** Billable time & costs: the cost / time entry this line bills. */
    billableSource?: BillableSourceRef | null;
    /** The line's service date (ISO timestamp; null = none). */
    serviceDate?: string | null;
    itemName: string | null;
    itemType: ItemType | null;
    unitOfMeasure: string | null;
    // Advanced Inventory detail (present only when stored for the line)
    siteId?: string | null;
    binId?: string | null;
    serialNumbers?: string[] | null;
    lotNumber?: string | null;
    lotExpiration?: string | null;
  }>;
}

interface LineRow {
  /** Find-as-you-type item field (datalist); itemId resolves on exact name match. */
  itemName: string;
  itemId: string | null;
  /** The line's own income/offset account (billable costs, retainage, finance charges, imports):
   *  round-tripped through an edit and cleared when the row's item changes (B1-1). */
  accountId?: string | null;
  itemType: ItemType | null;
  unitOfMeasure: string | null;
  description: string;
  quantity: string;
  rate: string;
  taxable: boolean;
  /** salesar (B9): the line's Sales Tax Code ('' / absent = the standard code for `taxable`). */
  salesTaxCodeId?: string;
  /** The line's own tax item, kept through an edit (the form has no column for it). */
  taxRateId?: string | null;
  jobId: string;
  /** The line's own class when it differs from the invoice's ('' / absent = the invoice class). */
  classId?: string;
  /** Discount items only: interpret `rate` as a % of the preceding body lines. */
  discountPercent: boolean;
  /** Advanced Inventory: site / bin / serials / lot the stock is sold from. */
  inv?: InvDetail;
  /** Advanced pricing: the user typed this rate, so automatic prices must not replace it. */
  rateManual?: boolean;
  /** Progress invoicing: the estimate line this row bills (kept through an edit; cleared
   *  when the row's item changes). */
  estimateLineId?: string | null;
  /** Billable time & costs this row bills (kept through an edit; cleared when the item changes,
   *  and a deleted row puts the cost back on the Time/Costs list). */
  billableSource?: BillableSourceRef | null;
  /** The day the line's work was done (QB "Serviced", YYYY-MM-DD; '' / absent = none). */
  serviceDate?: string;
  /** Set while this row's bundle is loading its parts: how the row is found again (expandBundle). */
  expandingBundle?: string;
}

type BillableSourceRef = { kind: 'bill_line' | 'expense_line' | 'time_entry' | 'mileage_log'; id: string };

/** Unbilled billable time & costs (GET /api/billables?customerId=). */
interface BillableCost {
  id: string;
  source: 'bill' | 'expense';
  date: string;
  ref: string | null;
  description: string | null;
  amount: string;
  jobId: string | null;
}

interface BillableTime {
  id: string;
  date: string;
  description: string | null;
  hours: string;
  rate: string;
  /** B13: where the rate came from ('billing_rate_level' → "<level> rate"). */
  rateSource?: string;
  rateLevelName?: string | null;
  amount: string;
  serviceItemId: string | null;
  jobId: string | null;
}

/** A billable mileage trip (0102): billed as its item, miles x the item's price. */
interface BillableTrip {
  id: string;
  date: string;
  description: string | null;
  miles: string;
  itemName: string;
  rate: string;
  amount: string;
}

interface Billables {
  costs: BillableCost[];
  time: BillableTime[];
  /** Missing from an older server: no trips. */
  mileage?: BillableTrip[];
}

interface CustomFieldDef {
  name: string;
}

type DiscountType = 'amount' | 'percent';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statusLabel(status: InvoiceStatus): string {
  if (status === 'draft') return 'Pending';
  if (status === 'open') return 'Open';
  if (status === 'partial') return 'Partial';
  if (status === 'paid') return 'Paid';
  return 'Void';
}

type LineKind = 'income' | 'discount' | 'subtotal' | 'payment' | 'sales_tax';

function lineKind(l: { itemType: ItemType | null }): LineKind {
  if (l.itemType === 'discount' || l.itemType === 'subtotal' ||
      l.itemType === 'payment' || l.itemType === 'sales_tax') {
    return l.itemType;
  }
  return 'income';
}

/** An Item typed on a line that matched nothing on the Item List: the message, else null. */
function unknownItemMessage(l: { itemName: string; itemId: string | null }): string | null {
  const typed = l.itemName.trim();
  if (!typed || l.itemId) return null;
  return `Item '${typed}' isn't on the Item List. Add it as a new item, pick one from the list, or clear the Item box.`;
}

const KIND_BADGES: Partial<Record<ItemType, { label: string; tone: 'info' | 'success' | 'warning' | 'danger' | 'neutral' }>> = {
  bundle: { label: 'Bundle', tone: 'neutral' },
  discount: { label: 'Discount', tone: 'danger' },
  subtotal: { label: 'Subtotal', tone: 'neutral' },
  payment: { label: 'Payment', tone: 'success' },
  sales_tax: { label: 'Sales Tax', tone: 'warning' },
  other_charge: { label: 'Other Charge', tone: 'info' },
};

interface LiveTotals {
  /** Computed amount per line (same index as the lines array). */
  amounts: number[];
  subtotal: number;
  discount: number;
  tax: number;
  payments: number;
  total: number;
  /** Retainage held back (part of the total, not due yet). */
  retainage: number;
  /** Total less retainage (before payment lines). */
  dueNow: number;
  balanceDue: number;
  /** What the selected billables add (cost + markup lines + time). */
  billables: number;
}

/**
 * Mirror the service math, item-type aware:
 *  - income lines add to the subtotal (+ taxable base when taxed)
 *  - discount lines subtract (flat qty*rate, or % of the preceding body lines)
 *  - subtotal lines display the running body sum (and reset the group)
 *  - payment lines reduce the balance due (not the subtotal)
 *  - sales_tax lines add straight to the tax amount
 * Selected billables flow in as extra non-taxable income. Everything is Decimal and rounded at
 * the steps the server rounds (lib/invoiceLineMath.ts invoiceFormTotals): a %-discount line's
 * amount is sent as its flat rate, and the header discount / tax / total shown are what saves.
 */
function computeTotals(
  lines: LineRow[],
  discount: string,
  discountType: DiscountType,
  taxRate: string,
  billables: LiveBillables | null,
  retainagePercent: string,
): LiveTotals {
  const t = invoiceFormTotals({
    lines: lines.map((l) => ({
      kind: lineKind(l),
      quantity: l.quantity,
      rate: l.rate,
      taxable: l.taxable,
      discountPercent: l.discountPercent,
    })),
    discount,
    discountType,
    taxRate,
    billables,
    retainagePercent,
  });
  return {
    amounts: t.amounts.map((a) => a.toNumber()),
    subtotal: t.subtotal.toNumber(),
    discount: t.discount.toNumber(),
    tax: t.tax.toNumber(),
    payments: t.payments.toNumber(),
    total: t.total.toNumber(),
    retainage: t.retainage.toNumber(),
    dueNow: t.dueNow.toNumber(),
    balanceDue: t.balanceDue.toNumber(),
    billables: t.billables.toNumber(),
  };
}

const EMPTY_LINE: LineRow = {
  itemName: '',
  itemId: null,
  itemType: null,
  unitOfMeasure: null,
  description: '',
  quantity: '',
  rate: '',
  taxable: true,
  jobId: '',
  discountPercent: false,
};

/**
 * A recalled line (smart defaults: the customer's last invoice) as a form row. The item id is
 * kept even before the item list has loaded (its name is filled in when it arrives), and so is
 * a line class that differs from the recalled invoice class.
 */
function rowFromRecall(l: SmartLine, items: Item[], headerClassId: string | null): LineRow {
  return { ...EMPTY_LINE, ...invoiceFieldsFromRecall(l, items, headerClassId) };
}

// ---------------------------------------------------------------------------
// Invoice Modal (create + edit)
// ---------------------------------------------------------------------------

interface InvoiceModalProps {
  open: boolean;
  /** Full invoice to prefill — null = create mode. */
  editing: InvoiceDetail | null;
  onClose: () => void;
  customers: Customer[];
  /** Quick Add put a new customer on the list. */
  onCustomerAdded?: (c: Customer) => void;
  items: Item[];
  /** Quick Add put a new item on the Item List. */
  onItemAdded?: (item: Item) => void;
  /**
   * Save & Print saved the invoice but the print window could not be opened (a browser that holds
   * back pop-ups): the page offers the PDF with a button of its own.
   */
  onPrintBlocked?: (invoiceId: string, number: string) => void;
  taxRates: TaxRate[];
  classes: ClassRow[];
  jobs: Job[];
  customFieldDefs: CustomFieldDef[];
  onSaved: () => void;
  /** cmdbar: values from the command bar for a NEW invoice (the user still reviews and saves). */
  prefill?: FormPrefill | null;
  /** QB's Previous / Next / Revert / Journal toolbar (components/TransactionNav.tsx). */
  nav?: React.ReactNode;
  /** A NEW invoice for this job (Customer Center job row > Invoice): Customer:Job starts on it. */
  startJobId?: string | null;
}

function InvoiceModal({
  open,
  editing,
  onClose,
  customers,
  onCustomerAdded,
  items,
  onItemAdded,
  onPrintBlocked,
  taxRates,
  classes,
  jobs,
  customFieldDefs,
  onSaved,
  prefill = null,
  nav = null,
  startJobId = null,
}: InvoiceModalProps) {
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const returnAfterSaveRef = useRef(false);
  const isVoidReadOnly = editing?.status === 'void';
  // QuickBooks' Customer:Job: each customer, then its jobs as "Customer:Job" (ids "job:<id>").
  const customerChoices = useMemo(
    () =>
      customers.flatMap((c) => [
        { id: c.id, label: c.displayName },
        ...jobs.filter((j) => j.customerId === c.id).map((j) => ({ id: `job:${j.id}`, label: `${c.displayName}:${j.name}` })),
      ]),
    [customers, jobs],
  );
  const [customerId, setCustomerId] = useState('');
  /** The job picked in the Customer:Job field: new lines (and lines without a job) get it. */
  const [headerJobId, setHeaderJobId] = useState('');
  const [date, setDate] = useState(() => todayISO());
  const [dueDate, setDueDate] = useState('');
  const [terms, setTerms] = useState('');
  // Terms list entries (custom and date-driven terms included).
  const termsChoices = useTermsChoices();
  const [taxRateId, setTaxRateId] = useState('');
  const [classId, setClassId] = useState('');
  const [salesRepId, setSalesRepId] = useState('');
  const [salesReps, setSalesReps] = useState<Array<{ id: string; name: string; isActive?: boolean }>>([]);
  /** Smart defaults: what was recalled from the customer's last invoice (shown under Customer). */
  const [recallText, setRecallText] = useState('');
  /** Tax item recalled from the last invoice — wins over the customer's default tax item. */
  const recalledTaxRef = useRef<string | null>(null);
  /** Current terms (so a late due-date lookup for replaced terms is ignored). */
  const termsRef = useRef('');
  /** The due date was typed (not worked out from the terms): a new invoice date leaves it alone. */
  const dueTyped = useRef(false);
  /** The latest invoice date (a late due-date lookup for an older date is ignored). */
  const dateRef = useRef('');
  const [discount, setDiscount] = useState('');
  const [discountType, setDiscountType] = useState<DiscountType>('amount');
  const [currency, setCurrency] = useState('');
  const [exchangeRate, setExchangeRate] = useState('');
  const [memo, setMemo] = useState('');
  const [ship, setShip] = useState<ShippingState>(EMPTY_SHIPPING);
  const [lines, setLines] = useState<LineRow[]>([{ ...EMPTY_LINE }]);
  // Recalled lines keep their item id even when the item list had not loaded yet: show the
  // item's name / type / unit once it arrives.
  useEffect(() => {
    setLines((prev) => fillRecalledItems(prev, items));
  }, [items]);
  const [saving, setSaving] = useState(false);
  const [saveAsPending, setSaveAsPending] = useState(false);
  /** A document dropped on a NEW invoice: attached to the invoice once saved. */
  const [docFile, setDocFile] = useState<File | null>(null);
  /** Terms / due date the document gave: the customer's own terms (and recall) leave them alone. */
  const docHeaderRef = useRef<{ terms: string | null; dueDate: string | null } | null>(null);
  /** Shown under Customer:Job after the form was filled from a dropped document. */
  const [docNote, setDocNote] = useState('');
  const [customValues, setCustomValues] = useState<Record<string, string>>({});

  // Billable time & costs (create mode only).
  const [billables, setBillables] = useState<Billables | null>(null);
  const [selectedCostIds, setSelectedCostIds] = useState<Set<string>>(new Set());
  const [selectedTimeIds, setSelectedTimeIds] = useState<Set<string>>(new Set());
  const [selectedTripIds, setSelectedTripIds] = useState<Set<string>>(new Set());
  const [markupPercent, setMarkupPercent] = useState('');
  // Invoice # (pre-filled with the next number, editable; a duplicate asks to confirm).
  const invNumber = useDocNumber('invoice', open, editing ? (editing.refNumber || String(editing.invoiceNumber)) : null);
  const refNumber = invNumber.value;
  const setRefNumber = invNumber.setValue;
  // Fix errors where they happen: server fix suggestions (duplicate number, closed period, not
  // enough stock, sales tax off, ...) + inline field messages.
  const fixer = useErrorFixes<InvoiceBody>();
  const [showErrors, setShowErrors] = useState(false);
  // Flags a fix set that have no form field ("Save anyway", "Sell anyway"): kept for the next save.
  const [fixFlags, setFixFlags] = useState<Record<string, unknown>>({});
  // Retainage (contractors): % of the total held back in Retainage Receivable until billed.
  const [retainagePercent, setRetainagePercent] = useState('');
  // Customer defaults (new invoices): tax item / non-taxable tax code and default ship-to.
  const custDefaults = useCustomerSalesDefaults(open ? customerId : null);
  useEffect(() => {
    if (!custDefaults || editing) return;
    // A new invoice never starts on a tax item that has been made inactive.
    setTaxRateId(
      custDefaults.taxable
        ? (activeTaxItemId(recalledTaxRef.current, taxRates) ?? activeTaxItemId(custDefaults.taxRateId, taxRates) ?? '')
        : '',
    );
    const st = defaultShipToState(custDefaults);
    if (st) setShip((prev) => ({ ...prev, shipTo: st }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [custDefaults]);
  // salesar: Customer Message (B8) and the per-line Sales Tax Code column (B9).
  const [customerMessageId, setCustomerMessageId] = useState('');
  const customerMessages = useCustomerMessages(open);
  const taxCodes = useSalesTaxCodes(open);
  const customerTax = customerTaxStatus(custDefaults);

  const itemNameById = new Map(items.map((it) => [it.id, it.name]));
  const prefs = usePreferences();
  // QB's per-line "Tax" column (Sales Tax Code) only while sales tax is on (or the invoice has a tax item).
  const showTaxColumn = prefs.company.salesTaxEnabled || !!taxRateId;
  // Smart defaults (lib/useSmartDefaults.ts): default date + recall the customer's last invoice.
  const smart = useSmartDefaults('invoice');
  termsRef.current = terms;
  dateRef.current = date;

  // Sales reps for the Rep field (list permission may be missing: then the field just hides).
  useEffect(() => {
    if (!open) return;
    let live = true;
    api
      .get<Array<{ id: string; name: string; isActive?: boolean }>>('/api/sales-reps')
      .then((r) => live && setSalesReps(Array.isArray(r) ? r : []))
      .catch(() => live && setSalesReps([]));
    return () => {
      live = false;
    };
  }, [open]);

  // Reset / prefill form when the modal opens.
  useEffect(() => {
    if (!open) return;
    if (editing) {
      setCustomerId(editing.customerId);
      setDate(editing.date ? editing.date.slice(0, 10) : todayISO());
      setDueDate(editing.dueDate ? editing.dueDate.slice(0, 10) : '');
      // A saved due date counts as typed unless it is what the terms give for the saved date
      // (then a new invoice date moves it, as on a new invoice).
      dueTyped.current = Boolean(editing.dueDate);
      if (editing.dueDate && editing.terms && editing.date) {
        const savedDue = editing.dueDate.slice(0, 10);
        void fetchDueDateForTerms(editing.date.slice(0, 10), editing.terms).then((due) => {
          if (due && due === savedDue) dueTyped.current = false;
        });
      }
      setTerms(editing.terms ?? '');
      setTaxRateId(editing.taxRateId ?? '');
      setClassId(editing.classId ?? '');
      setSalesRepId(editing.salesRepId ?? '');
      // The stored discount is the resolved dollar amount — prefill as a flat amount.
      setDiscount(Number(editing.discount) > 0 ? editing.discount : '');
      setDiscountType('amount');
      setCurrency(editing.currency ?? '');
      setExchangeRate(
        editing.currency && editing.exchangeRate ? String(Number(editing.exchangeRate)) : '',
      );
      setMemo(editing.memo ?? '');
      setShip(shippingFromDoc(editing));
      setRetainagePercent(
        editing.retainagePercent && Number(editing.retainagePercent) > 0 ? String(Number(editing.retainagePercent)) : '',
      );
      setSaveAsPending(editing.status === 'draft');
      setCustomValues(editing.customFields ?? {});
      // The saved message shows even if it was made inactive since.
      setCustomerMessageId(editing.customerMessageId ?? '');
      setLines(
        editing.lines.map((l) => ({
          itemName: l.itemName ?? (l.itemId ? (itemNameById.get(l.itemId) ?? '') : ''),
          itemId: l.itemId,
          accountId: l.accountId ?? null,
          itemType: l.itemType,
          unitOfMeasure: l.unitOfMeasure,
          description: l.description ?? '',
          quantity: String(Number(l.quantity)),
          rate: String(Number(l.rate)),
          taxable: l.taxable,
          // Lines saved before codes have none: they show the standard code for `taxable`.
          salesTaxCodeId: l.salesTaxCodeId ?? '',
          taxRateId: l.taxRateId ?? null,
          jobId: l.jobId ?? '',
          classId: lineClassOverride(l.classId, editing.classId),
          discountPercent: false,
          inv: invFromLine(l),
          // Saved invoices keep their stored rates; the badge still flags rule differences.
          rateManual: true,
          estimateLineId: l.estimateLineId ?? null,
          billableSource: l.billableSource ?? null,
          serviceDate: l.serviceDate ? l.serviceDate.slice(0, 10) : '',
        })),
      );
      // Every line on one of this customer's jobs: the header shows "Customer:Job".
      const lineJobs = new Set(editing.lines.map((l) => l.jobId ?? ''));
      const onlyJob = editing.jobId ?? (lineJobs.size === 1 ? [...lineJobs][0] : '');
      setHeaderJobId(onlyJob && jobs.some((j) => j.id === onlyJob && j.customerId === editing.customerId) ? onlyJob : '');
    } else {
      setCustomerId('');
      setHeaderJobId('');
      // My Preferences > General "Default date": today, or the last invoice date entered this session.
      setDate(smart.defaultDate());
      setDueDate('');
      dueTyped.current = false;
      setTerms('');
      setTaxRateId('');
      setClassId('');
      setSalesRepId('');
      setDiscount('');
      setDiscountType('amount');
      setCurrency('');
      setExchangeRate('');
      // Preferences > Sales & Customers: default customer message.
      setMemo(prefs.company.defaultInvoiceMemo ?? '');
      setShip(shippingFromDoc(null));
      setSaveAsPending(false);
      setRetainagePercent('');
      setCustomValues({});
      setCustomerMessageId('');
      setLines([{ ...EMPTY_LINE }]);
      // cmdbar: a command-bar prefill ("invoice Acme 3 hours consulting").
      if (prefill) {
        setCustomerId(prefill.customerId ?? '');
        if (prefill.date) setDate(prefill.date);
        if (prefill.memo) setMemo(prefill.memo);
        if (prefill.lines.length) {
          setLines(
            prefill.lines.map((l) => ({
              ...EMPTY_LINE,
              itemName: l.itemName ?? '',
              itemId: l.itemId ?? null,
              itemType: (l.itemType as ItemType | undefined) ?? null,
              description: l.description ?? '',
              quantity: l.quantity ?? '',
              rate: l.rate ?? '',
              // The item's Sales Tax Code unless the command said taxable / not (B9).
              ...filledLineTaxCode(
                l.itemId ? items.find((it) => it.id === l.itemId) : null,
                taxCodes,
                l.taxable,
              ),
              rateManual: !!l.rateFromUser,
            })),
          );
        }
      }
    }
    startJobAppliedRef.current = false;
    setDocFile(null);
    docHeaderRef.current = null;
    setDocNote('');
    setRecallText('');
    recalledTaxRef.current = null;
    setBillables(null);
    fixer.clear();
    setFixFlags({});
    setShowErrors(false);
    setSelectedCostIds(new Set());
    setSelectedTimeIds(new Set());
    setSelectedTripIds(new Set());
    // Preferences > Time & Expenses: default markup on billable costs.
    setMarkupPercent(prefs.company.defaultMarkupPercent > 0 ? String(prefs.company.defaultMarkupPercent) : '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing, prefill, startJobId]);

  // Customer Center > a job's Invoice: the new invoice starts on that Customer:Job (once the jobs
  // list has loaded — it can arrive after the form opens).
  const startJobAppliedRef = useRef(false);
  useEffect(() => {
    if (!open || editing || !startJobId || startJobAppliedRef.current) return;
    const job = jobs.find((j) => j.id === startJobId);
    if (!job?.customerId) return;
    startJobAppliedRef.current = true;
    setCustomerId(job.customerId);
    setHeaderJobId(job.id);
    setLines((prev) => prev.map((l) => (l.jobId ? l : { ...l, jobId: job.id })));
  }, [open, editing, startJobId, jobs]);

  // New invoice: due date follows the customer's terms (else the default terms preference).
  useEffect(() => {
    if (!open || editing || !customerId || !date) return;
    // Terms or a due date read off a dropped document win over the customer's terms.
    if (docHeaderRef.current?.terms || docHeaderRef.current?.dueDate) return;
    const cust = customers.find((c) => c.id === customerId);
    const custTerms = cust?.terms || prefs.company.defaultCustomerTerms;
    setTerms(custTerms ?? '');
    // Terms list entries (Standard or Date-Driven) via /api/terms/compute.
    let live = true;
    void fetchDueDateForTerms(date, custTerms).then((due) => {
      if (live && due && termsRef.current === (custTerms ?? '') && dateRef.current === date) {
        dueTyped.current = false;
        setDueDate(due);
      }
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing, customerId]);

  // QB "Recall the last transaction for a name" (My Preferences > General): a NEW invoice for
  // this customer starts from their last one — items, rates, terms, sales rep, class, tax item
  // and memo. Never replaces lines the user already typed.
  const { recall } = smart;
  useEffect(() => {
    setRecallText('');
    recalledTaxRef.current = null;
    if (!open || editing || !customerId) return;
    let live = true;
    void recall(customerId).then((d) => {
      if (!live || !d) return;
      const h = d.header;
      if (h.terms && !(docHeaderRef.current?.terms || docHeaderRef.current?.dueDate)) {
        const t = h.terms;
        setTerms(t);
        termsRef.current = t;
        if (date) {
          void fetchDueDateForTerms(date, t).then((due) => {
            if (live && due && termsRef.current === t && dateRef.current === date) {
              dueTyped.current = false;
              setDueDate(due);
            }
          });
        }
      }
      if (h.salesRepId) setSalesRepId(h.salesRepId);
      if (h.classId) setClassId(h.classId);
      const recalledTax = activeTaxItemId(h.taxRateId, taxRates);
      if (recalledTax) {
        recalledTaxRef.current = recalledTax;
        setTaxRateId(recalledTax);
      }
      if (h.memo) {
        const m = h.memo;
        setMemo((prev) => (!prev.trim() || prev === (prefs.company.defaultInvoiceMemo ?? '') ? m : prev));
      }
      if (d.lines.length > 0) {
        setLines((prev) =>
          prev.every((l) => !l.itemId && !l.itemName.trim() && !l.description.trim() && !l.rate)
            ? d.lines.map((l) => rowFromRecall(l, items, h.classId))
            : prev,
        );
      }
      setRecallText(recallNote(d));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing, customerId, recall]);

  /** Terms picked on the form: the due date follows them. */
  function handleTermsChange(value: string) {
    setTerms(value);
    if (!value || !date) return;
    void fetchDueDateForTerms(date, value).then((due) => {
      if (!due) return;
      dueTyped.current = false;
      setDueDate(due);
    });
  }

  /** Invoice date changed: a due date worked out from the terms moves with it (a typed one stays). */
  function handleDateChange(value: string) {
    setDate(value);
    dateRef.current = value;
    const t = termsRef.current;
    if (dueTyped.current || !value || !t) return;
    void fetchDueDateForTerms(value, t).then((due) => {
      if (due && !dueTyped.current && dateRef.current === value && termsRef.current === t) setDueDate(due);
    });
  }

  // When a customer is selected: load their unbilled billables. Prices (price level, price rules
  // and customer-specific prices) come from the pricing engine via usePriceQuotes below (B12).
  useEffect(() => {
    if (!open || !customerId) {
      setBillables(null);
      setSelectedCostIds(new Set());
      setSelectedTimeIds(new Set());
      setSelectedTripIds(new Set());
      return;
    }
    let cancelled = false;
    (async () => {
      if (!editing) {
        try {
          const b = await api.get<Billables>(`/api/billables?customerId=${customerId}`);
          if (!cancelled) {
            setBillables(b);
            setSelectedCostIds(new Set());
            setSelectedTimeIds(new Set());
            setSelectedTripIds(new Set());
          }
        } catch {
          // Non-fatal — billables section just won't show.
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, customerId, editing]);

  /**
   * "Fill the invoice from it" on a dropped document (components/DocumentDropZone.tsx): customer
   * (when it matches one on the list), number, dates, terms and lines (items matched by name, the
   * document's own rates kept). Nothing is saved; the person checks it and saves as usual.
   */
  function applyDocument(r: DocumentReading) {
    if (editing) return;
    const cust = r.match ? customers.find((c) => c.id === r.match!.id) : undefined;
    const readTerms = matchTermsChoice(r.terms, termsChoices);
    docHeaderRef.current = readTerms || r.dueDate ? { terms: readTerms?.value ?? null, dueDate: r.dueDate } : null;
    if (cust && cust.id !== customerId) {
      if (headerJobId) setHeaderJobId('');
      setCustomerId(cust.id);
    }
    if (r.number) setRefNumber(r.number.slice(0, 40));
    if (readTerms) {
      setTerms(readTerms.value);
      termsRef.current = readTerms.value;
    }
    if (r.dueDate) {
      setDueDate(r.dueDate);
      dueTyped.current = true;
    } else if (readTerms) {
      dueTyped.current = false;
    }
    if (r.date) handleDateChange(r.date);
    else if (readTerms && !r.dueDate) handleTermsChange(readTerms.value);
    if (r.lines.length) {
      setLines(
        r.lines.map((l) => {
          const item = l.itemId ? items.find((it) => it.id === l.itemId) : undefined;
          const quantity = l.quantity ?? '1';
          const rate = l.rate ?? (l.quantity ? '' : l.amount);
          return {
            ...EMPTY_LINE,
            ...(item ? { itemName: item.name, itemId: item.id, itemType: item.type, unitOfMeasure: item.unitOfMeasure } : {}),
            description: l.description,
            quantity,
            rate,
            ...filledLineTaxCode(item ?? null, taxCodes),
            jobId: headerJobId && (!cust || cust.id === customerId) ? headerJobId : '',
            // The document's own price: automatic prices must not replace it.
            rateManual: true,
          };
        }),
      );
    }
    const who = cust ? '' : r.partyName ? ` Customer read: "${r.partyName}" (pick it or add it).` : ' Pick the customer.';
    setDocNote(`Filled in from ${r.filename}.${who}`);
  }

  function updateLine(idx: number, patch: Partial<LineRow>) {
    setLines((prev) => {
      const next = [...prev];
      const row = { ...next[idx], ...patch };
      // A row switched to a different item no longer bills its estimate line or keeps its prior account override.
      if ('itemId' in patch && patch.itemId !== next[idx].itemId) {
        row.estimateLineId = null;
        row.billableSource = null;
        if (!('accountId' in patch)) row.accountId = null;
      }
      next[idx] = row;
      return next;
    });
  }

  // Advanced pricing: server-side price rules / price levels / customer prices per line.
  const quotes = usePriceQuotes(
    // Everything the server prices with (rep / job / line class rules applied only on save, as
    // "overridden" with the base price billed, when the form left them out).
    { customerId, date, classId: classId || null, salesRepId: salesRepId || null, jobId: headerJobId || null, currency: currency || null, exchangeRate: exchangeRate || null },
    lines.map((l) => ({ itemId: lineKind(l) === 'income' ? l.itemId : null, quantity: l.quantity || '1', classId: l.classId || null, jobId: l.jobId || null })),
  );
  useEffect(() => {
    setLines((prev) => {
      let changed = false;
      const next = prev.map((l, i) => {
        const qt = quotes[i];
        // Quotes are home-currency: a foreign-currency invoice shows them at its typed rate.
        // Quotes come back in the invoice's currency (the server converts at the rate it saves with).
        if (!qt || l.rateManual || l.itemId !== qt.itemId || samePrice(l.rate, qt.price)) return l;
        changed = true;
        return { ...l, rate: String(Number(qt.price)) };
      });
      return changed ? next : prev;
    });
  }, [quotes]);

  /** Expand a bundle item into its component lines (printed grouped under the bundle name). */
  async function expandBundle(idx: number, bundle: Item) {
    // The parts arrive later, and lines can be added, removed or moved in the meantime: the row
    // is marked now and found again by its mark, not by the line number it had when asked.
    const mark = `${bundle.id}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, itemName: bundle.name, expandingBundle: mark } : l)));
    const unmark = () => setLines((prev) => prev.map((l) => (l.expandingBundle === mark ? { ...l, expandingBundle: undefined } : l)));
    try {
      const res = await api.get<{ components: BundleComponent[] }>(
        `/api/items/${bundle.id}/components`,
      );
      const comps = res.components ?? [];
      if (comps.length === 0) {
        unmark();
        toast(`Bundle "${bundle.name}" has no components yet — added as a plain line.`, 'info');
        return;
      }
      const componentLines: LineRow[] = comps.map((c) => ({
        itemName: c.name,
        itemId: c.componentItemId,
        itemType: c.type,
        unitOfMeasure: c.unitOfMeasure,
        description: `${bundle.name}: ${c.description ?? c.name}`,
        quantity: String(Number(c.quantity)),
        // Base price first; the customer's price level / rules replace it via the quotes.
        rate: c.salesPrice ?? '0',
        // The component item's Sales Tax Code (B9), else Tax / Non by its taxable flag.
        ...itemLineTaxCode(
          items.find((it) => it.id === c.componentItemId) ?? { type: c.type, taxable: c.taxable },
          taxCodes,
        ),
        jobId: '',
        discountPercent: false,
      }));
      setLines((prev) => {
        const at = prev.findIndex((l) => l.expandingBundle === mark);
        // The row was removed while its parts loaded: there is nothing to expand any more.
        if (at < 0) return prev;
        const next = [...prev];
        next.splice(at, 1, ...componentLines);
        return next;
      });
      toast(`Expanded bundle "${bundle.name}" into ${comps.length} component line${comps.length !== 1 ? 's' : ''}.`, 'success');
    } catch {
      unmark();
      toast('Failed to load bundle components — added as a plain line.', 'danger');
    }
  }

  /** Item field changed: resolve exact (case-insensitive) name → auto-fill the line.
   *  Prices: the base sales price is filled at once; the pricing engine's quote (customer price
   *  level, price rules, customer-specific prices) then replaces it (B12, usePriceQuotes).
   *  Bundles expand into their component lines. Special types pre-fill sensibly. */
  function handleItemInput(idx: number, value: string) {
    const match = items.find((it) => it.name.toLowerCase() === value.trim().toLowerCase());
    if (match) {
      applyItem(idx, match);
    } else {
      // No item match — stays a manual description line (itemId null).
      updateLine(idx, { itemName: value, itemId: null, itemType: null, unitOfMeasure: null });
    }
  }

  /** Put an item on a line: name, description, price, tax code. A bundle expands into its parts. */
  function applyItem(idx: number, match: Item) {
    if (match.type === 'bundle') {
      // Replace this row with the bundle's component lines.
      void expandBundle(idx, match);
      return;
    }
    const isSpecial =
      match.type === 'discount' || match.type === 'subtotal' ||
      match.type === 'payment' || match.type === 'sales_tax';
    // The item's Sales Tax Code (B9): its own code, else Tax / Non by its taxable flag;
    // subtotal / payment / sales tax items carry none and are never taxed.
    const code = itemLineTaxCode(match, taxCodes);
    updateLine(idx, {
      itemName: match.name,
      itemId: match.id,
      itemType: match.type,
      unitOfMeasure: match.unitOfMeasure,
      description: match.description ?? match.name,
      rate: match.type === 'subtotal' ? '' : (match.salesPrice ?? ''),
      taxable: isSpecial ? match.type === 'discount' && code.taxable : code.taxable,
      salesTaxCodeId: code.salesTaxCodeId,
      quantity: match.type === 'subtotal' ? '' : lines[idx]?.quantity || '1',
      discountPercent: false,
      rateManual: false,
    });
  }

  // Quick Add (QB "Item Not Found"): an Item typed that is not on the Item List, or an empty
  // Item List, offers to set the item up without leaving the invoice.
  /** The line the new item is for (null = the first blank line), and the name typed. */
  const [itemAsk, setItemAsk] = useState<{ idx: number | null; name: string } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const linesRef = useRef(lines);
  linesRef.current = lines;

  // A closed invoice asks nothing (the form stays mounted while closed).
  useEffect(() => {
    if (!open) setItemAsk(null);
  }, [open]);

  /** Leaving the Item box with a name that is not on the list: offer to add it. */
  function offerUnknownItem(idx: number) {
    // After the click that took focus away has run: Cancel / Close on the invoice itself asks nothing.
    window.setTimeout(() => {
      const row = linesRef.current[idx];
      if (!openRef.current || !row || row.itemId) return;
      const typed = row.itemName.trim();
      if (typed) setItemAsk((cur) => cur ?? { idx, name: typed });
    }, 150);
  }

  /** The item just added goes on the Item List and onto its line (or the first blank line). */
  function placeNewItem(created: QuickAddedItem) {
    const item: Item = { ...created };
    onItemAdded?.(item);
    const ask = itemAsk;
    setItemAsk(null);
    if (ask && ask.idx !== null && lines[ask.idx]) {
      applyItem(ask.idx, item);
      return;
    }
    const blank = lines.findIndex((l) => !l.itemId && !l.itemName && !l.description && !l.quantity && !l.rate);
    if (blank >= 0) {
      applyItem(blank, item);
      return;
    }
    setLines((prev) => [...prev, { ...EMPTY_LINE, jobId: headerJobId }]);
    applyItem(lines.length, item); // runs on the row just added (state updates apply in order)
  }

  function addLine() {
    setLines((prev) => [...prev, { ...EMPTY_LINE, jobId: headerJobId }]);
  }

  function removeLine(idx: number) {
    // Keep at least one line (mirrors the per-row remove button being disabled).
    setLines((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
  }

  // Ctrl+Insert adds a line, Ctrl+Delete removes the focused row, Enter moves down.
  const grid = useGridKeys({ addRow: addLine, removeRow: removeLine, disabled: saving });

  // Advanced Inventory: sites/bins for item lines + scan-to-add (fills an empty line or
  // appends one, then runs the normal item lookup so prices/bundles behave as if typed).
  const adv = useAdvancedInventory(open);
  const [pendingScanIdx, setPendingScanIdx] = useState<number | null>(null);
  function addScannedItem(it: ScannedItem) {
    const emptyIdx = lines.findIndex((l) => !l.itemId && !l.itemName && !l.description && !l.quantity && !l.rate);
    if (emptyIdx >= 0) {
      handleItemInput(emptyIdx, it.name);
      return;
    }
    setLines((prev) => [...prev, { ...EMPTY_LINE, itemName: it.name, jobId: headerJobId }]);
    setPendingScanIdx(lines.length);
  }
  useEffect(() => {
    if (pendingScanIdx == null || !lines[pendingScanIdx]) return;
    const name = lines[pendingScanIdx].itemName;
    setPendingScanIdx(null);
    handleItemInput(pendingScanIdx, name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingScanIdx, lines]);

  function toggleCost(id: string) {
    setSelectedCostIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleTime(id: string) {
    setSelectedTimeIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleTrip(id: string) {
    setSelectedTripIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Jobs available for the selected customer (plus unassigned jobs).
  const customerJobs = jobs.filter((j) => !j.customerId || j.customerId === customerId);
  const selectedRate = taxRates.find((t) => t.id === taxRateId);
  // Editing with the same tax item: the rate the invoice was charged at (what the server keeps),
  // not the tax item's rate today.
  const chargedRate =
    editing && editing.taxRateId === taxRateId && editing.taxRateValue ? editing.taxRateValue : selectedRate?.rate;

  // Selected billables → extra (non-taxable) invoice lines. Markup applies to costs only, as its
  // own line per cost (lib/services/billables.ts), so each is rounded on its own.
  const billableTrips = billables?.mileage ?? [];
  const selectedBillables: LiveBillables | null = billables
    ? {
        costs: billables.costs.filter((c) => selectedCostIds.has(c.id)),
        // A trip is a line of miles x the item's price, rounded like time (hours x rate).
        time: [
          ...billables.time.filter((t) => selectedTimeIds.has(t.id)),
          ...billableTrips.filter((m) => selectedTripIds.has(m.id)).map((m) => ({ hours: m.miles, rate: m.rate })),
        ],
        markupPercent,
      }
    : null;
  const selectedBillableCount = selectedCostIds.size + selectedTimeIds.size + selectedTripIds.size;
  const hasBillablesSelected = selectedBillableCount > 0;

  const totals = computeTotals(
    // Each line is taxed as its Sales Tax Code says (a non-taxable customer: nothing is taxed).
    withShownTaxable(lines, taxCodes, customerTax),
    discount,
    discountType,
    chargedRate ?? '',
    selectedBillables,
    retainagePercent,
  );
  const billablesAmount = totals.billables;

  // Held-back retainage shown on the form (the server computes the same: round2(total × %)).
  const retainageHeld = totals.retainage;

  // Real-time non-blocking pre-save guardrails (duplicate invoice, date typos, negative total, expense account).
  const [inspectEntryId, setInspectEntryId] = useState<string | null>(null);
  const guardrailAccountIds = useMemo(() => {
    const ids: string[] = [];
    for (const l of lines) {
      if (lineKind(l) !== 'income') continue;
      const acctId = l.accountId || (l.itemId ? items.find((it) => it.id === l.itemId)?.incomeAccountId : null);
      if (acctId) ids.push(acctId);
    }
    return ids;
  }, [lines, items]);
  const guardrailCustomerName = useMemo(
    () => customers.find((c) => c.id === customerId)?.displayName ?? null,
    [customers, customerId],
  );
  const guardrails = useEntryGuardrails({
    kind: 'invoice',
    date,
    amount: totals.total.toFixed(2),
    customerId: customerId || null,
    payeeName: guardrailCustomerName,
    accountIds: guardrailAccountIds,
    excludeDocId: editing?.id ?? null,
    enabled: open && !isVoidReadOnly,
  });
  useEffect(() => {
    if (open) guardrails.resetDismissed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing?.id]);

  /** Inline field messages (lib/fieldValidation.ts), keyed by field / form line index. */
  function validateForm(): FieldErrors {
    const entries: Record<string, string | null> = {
      customer: requiredMessage(customerId, 'Choose the customer you are billing.'),
      date: dateMessage(date, 'Invoice date'),
      due: dateMessage(dueDate, 'Due date', {
        required: false,
        notBefore: date ? { value: date, what: 'the invoice date' } : undefined,
      }),
    };
    lines.forEach((l, idx) => {
      // An Item typed that is not on the Item List (a typo, a partial name) would save the line
      // with no item and post it to the default income account.
      const unknownItem = unknownItemMessage(l);
      if (unknownItem) {
        entries[`line-${idx}-item`] = `Line ${idx + 1}: ${unknownItem}`;
        return;
      }
      if (!(l.itemId || l.description || l.quantity || l.rate)) return;
      const kind = lineKind(l);
      const n = idx + 1;
      if (kind === 'subtotal') return; // computed server-side
      if (kind === 'discount') {
        if (!l.rate || (parseFloat(l.rate) || 0) === 0) {
          entries[`line-${idx}-rate`] = `Line ${n}: enter a discount ${l.discountPercent ? 'percent' : 'amount'}.`;
        } else if (l.discountPercent && Math.abs(totals.amounts[idx] ?? 0) < 0.005) {
          // The % is saved as its dollar amount: a % of nothing would save a $0.00 discount.
          entries[`line-${idx}-rate`] = `Line ${n}: this percent discount comes to $0.00 — put it under the lines (or the Subtotal item) it discounts.`;
        }
        return;
      }
      entries[`line-${idx}-qty`] = Number(l.quantity) > 0 ? null : `Line ${n}: the quantity must be more than zero.`;
      entries[`line-${idx}-rate`] = !l.rate.trim()
        ? `Line ${n}: enter the rate (price each).`
        : !Number.isFinite(Number(l.rate))
          ? `Line ${n}: the rate must be a number like 125.00.`
          : Number(l.rate) < 0
            ? `Line ${n}: the rate can't be negative (use a discount item instead).`
            : null;
    });
    return collectErrors(entries);
  }
  const fieldErrors: FieldErrors = showErrors ? validateForm() : {};

  /** Copy a fix's changes (request-body paths) back onto the form. `lineIdx` maps body → form lines. */
  function applyToForm(patched: InvoiceBody, fix: ErrorFix, lineIdx: number[]) {
    const flags = stickyFlags(fix, INVOICE_FIX_FLAGS);
    if (Object.keys(flags).length) setFixFlags((prev) => ({ ...prev, ...flags }));
    for (const op of fix.patch ?? []) {
      const value = getPath(patched, op.path);
      const str = typeof value === 'string' ? value : value == null ? '' : String(value);
      if (op.path === 'date') handleDateChange(str);
      else if (op.path === 'refNumber') setRefNumber(str);
      else if (op.path === 'taxRateId') setTaxRateId(str);
      else if (op.path === 'classId') setClassId(str);
    }
    for (const u of formLineUpdates<Record<string, unknown>, number>(fix, patched, 'lines', lineIdx)) {
      const v = u.line[u.field];
      if (u.field === 'quantity') updateLine(u.key, { quantity: v == null ? '' : String(v) });
      // "Remove the sales tax": the line no longer charges tax ('' = the standard "Non" code).
      else if (u.field === 'taxRateId' && (v == null || v === '')) updateLine(u.key, { taxable: false, salesTaxCodeId: '' });
    }
  }

  /** Save & Print was pressed: once the invoice is saved, open it as a PDF to print. */
  const printAfterSave = useRef(false);

  /** Save the invoice. Throws on failure (the fix presenter shows it). */
  async function send(payload: InvoiceBody) {
    setSaving(true);
    try {
      // Over the customer's credit limit / past the estimate: the server's CREDIT_LIMIT and
      // PROGRESS_OVERBILL warnings carry "Save anyway" fixes (overrideCreditLimit /
      // allowOverBilling, both audited), shown in the Fix panel like every other error.
      type SavedInvoice = { id?: string; refNumber?: string | null; invoiceNumber?: number | null };
      const saved = editing
        ? await api.patch<SavedInvoice>(`/api/invoices/${editing.id}`, payload)
        : await api.post<SavedInvoice>('/api/invoices', payload);
      // The document dropped on the form goes onto the new invoice (Doc Center attachment).
      if (!editing && docFile && saved?.id) {
        await uploadFiles([docFile], { entityType: 'invoice', entityId: saved.id });
        setDocFile(null);
      }
      // Save & Print: the saved invoice opens as a PDF, ready to print and mail.
      const printId = printAfterSave.current ? (editing?.id ?? saved?.id ?? null) : null;
      printAfterSave.current = false;
      // Smart default date: the date this new invoice was saved with (a "move the date" fix included).
      if (!editing) smart.rememberDate(typeof payload.date === 'string' ? payload.date : date);
      const shownNumber = (payload.refNumber as string | undefined) || editing?.refNumber || editing?.invoiceNumber;
      if (editing) {
        toast(`Invoice #${shownNumber} updated.`, 'success');
      } else {
        toast(saveAsPending ? 'Pending invoice saved (not posted).' : 'Invoice created.', 'success');
      }
      if (printId && !openInvoicePdf(printId)) {
        // The window was held back (a browser pop-up blocker): offer the PDF on a button instead.
        onPrintBlocked?.(printId, String(shownNumber ?? saved?.refNumber ?? saved?.invoiceNumber ?? ''));
      }
      fixer.clear();
      onSaved();
      onClose();
      if (returnAfterSaveRef.current && returnTarget) {
        returnAfterSaveRef.current = false;
        router.push(returnTarget.href);
      }
    } finally {
      setSaving(false);
    }
  }

  /** A filled-in line and its place on the form (the live amounts are kept by that place). */
  type IndexedLine = { l: (typeof lines)[number]; idx: number };
  /** The lines that carry anything. */
  const filledLines = (): IndexedLine[] =>
    lines.map((l, idx) => ({ l, idx })).filter(({ l }) => l.itemId || l.description || l.quantity || l.rate);

  /**
   * The invoice as the form shows it, as the API takes it. Save sends it; Memorize stores the same
   * thing less what belongs to one invoice only (lib/invoiceMemorize.ts), so the two never differ.
   */
  function buildBody(indexed: IndexedLine[]): Record<string, unknown> {
    const body: Record<string, unknown> = {
      customerId,
      date,
      dueDate: dueDate || undefined,
      // An edit that clears Terms clears them (left out, the old early-payment discount stayed).
      terms: terms || (editing ? null : undefined),
      taxRateId: taxRateId || null,
      // The header Customer:Job (job reports charge the header discount to it).
      jobId: headerJobId || (editing ? null : undefined),
      classId: classId || undefined,
      salesRepId: salesRepId || (editing ? null : undefined),
      discount: discount || undefined,
      discountType,
      currency: currency || undefined,
      exchangeRate: exchangeRate || undefined,
      retainagePercent: retainagePercent.trim() ? retainagePercent.trim() : null,
      memo: memo || undefined,
      customFields: customFieldDefs.length > 0 ? customValues : undefined,
      ...shippingPayload(ship),
      // B8: the Customer Message (null clears a saved one).
      customerMessageId: customerMessagePayload(customerMessageId),
      lines: indexed.map(({ l, idx }) => {
        const kind = lineKind(l);
        if (kind === 'subtotal') {
          // Server recomputes the amount from the preceding lines.
          return { itemId: l.itemId, description: l.description || null, quantity: 1, rate: 0, taxable: false };
        }
        if (kind === 'discount' && l.discountPercent) {
          // Convert the live %-of-preceding-lines amount into a flat negative rate.
          return {
            itemId: l.itemId,
            ...(l.accountId ? { accountId: l.accountId } : {}),
            description: l.description || null,
            quantity: 1,
            rate: totals.amounts[idx].toFixed(2),
            // B9: the line's Sales Tax Code (the server decides taxability from it).
            ...lineTaxPayload(l, taxCodes, customerTax),
            jobId: l.jobId || null,
            classId: l.classId || null,
            serviceDate: l.serviceDate || null,
            ...(editing ? { estimateLineId: l.estimateLineId ?? null } : {}),
          };
        }
        return {
          itemId: l.itemId,
          ...(l.accountId ? { accountId: l.accountId } : {}),
          description: l.description || null,
          quantity: l.quantity,
          rate: l.rate,
          // B9: the line's Sales Tax Code (the server decides taxability from it).
          ...lineTaxPayload(l, taxCodes, customerTax),
          jobId: l.jobId || null,
          classId: l.classId || null,
          // QB "Serviced": the day the line's work was done (null = none).
          serviceDate: l.serviceDate || null,
          // A line taxed by its own tax item keeps it (dropped, a memo edit re-taxed the line).
          ...(l.taxRateId ? { taxRateId: l.taxRateId } : {}),
          ...inventoryLinePayload(l.inv),
          // Edits send each row's estimate link back so progress billing stays on the right line,
          // and its billable cost / time link so only a deleted row unbills its source.
          ...(editing ? { estimateLineId: l.estimateLineId ?? null, billableSource: l.billableSource ?? null } : {}),
        };
      }),
    };
    return body;
  }

  async function handleSubmit(allowDuplicateNumber = false) {
    setShowErrors(true);
    const errs = validateForm();
    if (hasErrors(errs)) {
      focusFirstError('inv', errs);
      return;
    }

    // Pair each line with its index so per-line live amounts stay aligned.
    const indexed = filledLines();
    if (indexed.length === 0 && !hasBillablesSelected) {
      toast('Add at least one line item or select billables.', 'danger'); return;
    }

    const payload = buildBody(indexed);

    if (!editing) payload.status = saveAsPending ? 'draft' : 'open';
    // Invoice # on new AND edited invoices (QB lets you retype it; a duplicate asks first).
    // A typed number (an untouched suggested number is left to the server: docNumberPayload).
    if (invNumber.payload) payload.refNumber = invNumber.payload;
    if (allowDuplicateNumber) payload.allowDuplicateNumber = true;
    const retPct = parseFloat(retainagePercent);
    if (retainagePercent.trim() && (!Number.isFinite(retPct) || retPct < 0 || retPct > 100)) {
      toast('Retainage must be a percent between 0 and 100.', 'danger');
      return;
    }

    if (!editing && hasBillablesSelected && billables) {
      payload.billables = {
        billLineIds: billables.costs
          .filter((c) => c.source === 'bill' && selectedCostIds.has(c.id))
          .map((c) => c.id),
        expenseLineIds: billables.costs
          .filter((c) => c.source === 'expense' && selectedCostIds.has(c.id))
          .map((c) => c.id),
        timeEntryIds: billables.time.filter((t) => selectedTimeIds.has(t.id)).map((t) => t.id),
        mileageLogIds: billableTrips.filter((m) => selectedTripIds.has(m.id)).map((m) => m.id),
        // Always the markup shown on the form: a cleared field is no markup. Leaving it out made
        // the server apply the Preferences default markup the user had just removed.
        markupPercent: markupPercent.trim() || '0',
      };
    }

    // Preferences: date range warning.
    if (!confirmTransactionDate(date, prefs)) return;
    // Not enough inventory to sell: the server warns (NEGATIVE_STOCK) with fixes — sell anyway,
    // sell only what is on hand, or adjust quantity on hand. Pending invoices relieve no stock.
    if (!(editing ? editing.status === 'draft' : saveAsPending)) payload.checkStock = true;
    // Fixes chosen earlier on this form (Save anyway / Sell anyway) still apply.
    Object.assign(payload, fixFlags);

    const lineIdx = indexed.map(({ idx }) => idx);
    const ctx: FixContext<InvoiceBody> = {
      payload,
      resubmit: send,
      applyToForm: (patched, fix) => applyToForm(patched, fix, lineIdx),
      fallback: 'Failed to save invoice.',
    };
    // Class tracking "warn when a transaction has no class": offer fixes instead of a yes/no box.
    if (classWarningApplies(classId, prefs)) {
      fixer.offer(
        { title: 'This invoice has no class', message: 'Your preferences ask for a class on every transaction.' },
        missingClassFixes({ paths: ['classId'], suggested: classes.length === 1 ? classes[0] : null }),
        ctx,
      );
      return;
    }
    try {
      await send(payload);
    } catch (err: unknown) {
      // Duplicate invoice number, closed period, sales tax off, not enough stock, ... → Fix buttons.
      fixer.report(err, ctx);
    }
  }

  return (
    <>
    <Modal
      size="lg"
      open={open}
      onClose={onClose}
      title={
        editing
          ? `${isVoidReadOnly ? 'View' : 'Edit'} Invoice #${editing.refNumber || editing.invoiceNumber}${editing.status === 'draft' ? ' (Pending)' : isVoidReadOnly ? ' (Void)' : ''}`
          : 'New Invoice'
      }
      confirmChanges={!isVoidReadOnly}
      footer={
        isVoidReadOnly ? (
          <Button variant="secondary" onClick={onClose}>Close</Button>
        ) : (
        <>
          {!editing && (
            <label className="mr-auto flex items-center gap-2 text-sm text-navy/70 select-none">
              <input
                type="checkbox"
                checked={saveAsPending}
                onChange={(e) => setSaveAsPending(e.target.checked)}
                className="accent-electric"
              />
              Save as pending (don&apos;t post yet)
            </label>
          )}
          <MemorizeButton
            docType="invoice"
            shortcut={open}
            defaultName={customers.find((c) => c.id === customerId)?.displayName}
            getTemplate={() => {
              if (!customerId) return 'Pick a customer before memorizing.';
              const indexed = filledLines();
              if (!indexed.some(({ l }) => (l.itemId || l.description) && lineKind(l) !== 'subtotal')) {
                return 'Add at least one line before memorizing.';
              }
              // The whole invoice as Save would send it: header discount, terms, rep, currency,
              // retainage, ship-to, subtotal and discount lines, each line's class and tax.
              return memorizedInvoiceTemplate(buildBody(indexed));
            }}
          />
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <SaveAndNewButton disabled={saving} />
          <Button
            variant="secondary"
            data-shortcut="print"
            disabled={saving}
            title="Save this invoice and open it as a PDF to print and mail"
            onClick={() => {
              printAfterSave.current = true;
              returnAfterSaveRef.current = false;
              void handleSubmit();
            }}
          >
            <Printer className="h-4 w-4" /> Save &amp; Print
          </Button>
          <Button
            data-shortcut="save-close"
            onClick={() => {
              printAfterSave.current = false;
              returnAfterSaveRef.current = false;
              void handleSubmit();
            }}
            loading={saving}
          >
            {saveAsPending && !editing ? 'Save Pending' : 'Save & Close'}
          </Button>
          <SaveAndReturnButton
            target={returnTarget}
            onClick={() => {
              printAfterSave.current = false;
              returnAfterSaveRef.current = true;
              void handleSubmit();
            }}
            loading={saving}
          />
        </>
        )
      }
    >
      <div className="space-y-4" data-qb-tab-order="">
        {nav}
        {!editing && <PrefillNotice note={prefill?.note} />}
        {fixer.panel}
        {isVoidReadOnly && (
          <div className="rounded-lg bg-slate-100 border border-slate-300 px-3 py-2 text-xs text-navy/75">
            This invoice has been voided and is read-only. Press <span className="font-semibold">Ctrl+H</span> (or click Journal above) to inspect its transaction history.
          </div>
        )}
        {editing && !isVoidReadOnly && editing.status !== 'draft' && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            Saving changes re-posts this invoice (and any cost of goods) so your books stay
            balanced. Payments already received stay applied, so the new amount due can&apos;t be
            less than what has been paid. The date must be after your closing date.
          </div>
        )}
        {editing && editing.status === 'draft' && (
          <div className="rounded-lg bg-navy/5 px-3 py-2 text-xs text-navy/60">
            This invoice is pending — nothing has been posted to the GL yet. Use{' '}
            <span className="font-semibold">Post</span> on the invoice list when it is ready.
          </div>
        )}

        {!editing && (
          <DocumentDropZone kind="invoice" file={docFile} onFileChange={setDocFile} onRead={applyDocument} disabled={saving} />
        )}
        {/* Customer */}
        <div>
          <Label htmlFor="inv-customer" required>Customer:Job</Label>
          <NameField
            id="inv-customer"
            nameType="customer"
            value={headerJobId ? `job:${headerJobId}` : customerId}
            choices={customerChoices}
            onChange={(v) => {
              if (v.startsWith('job:')) {
                const job = jobs.find((j) => `job:${j.id}` === v);
                if (!job?.customerId) return;
                setCustomerId(job.customerId);
                setHeaderJobId(job.id);
                // QuickBooks: the job is the invoice's — lines without their own job take it.
                setLines((prev) => prev.map((l) => (l.jobId ? l : { ...l, jobId: job.id })));
                return;
              }
              // Back to the customer alone: lines that only had the header's job lose it.
              if (headerJobId) setLines((prev) => prev.map((l) => (l.jobId === headerJobId ? { ...l, jobId: '' } : l)));
              setHeaderJobId('');
              setCustomerId(v);
            }}
            onAdded={(n) => onCustomerAdded?.({ id: n.id, displayName: n.label })}
            placeholder="Type a customer name…"
            autoFocus
            aria-required="true"
            {...fieldA11y('inv', 'customer', fieldErrors)}
          />
          <FieldError formId="inv" name="customer" errors={fieldErrors} />
          {recallText && <p className="mt-1 text-xs text-electric" role="status">{recallText}</p>}
          {docNote && <p className="mt-1 text-xs text-electric" role="status">{docNote}</p>}
        </div>

        {/* Invoice number (QB "Invoice #"): pre-filled with the next number, letters allowed */}
        <div>
          <Label htmlFor="inv-number">Invoice #</Label>
          <DocNumberInput
            id="inv-number"
            value={refNumber}
            maxLength={50}
            placeholder="Leave blank for the next number"
            onChange={(e) => setRefNumber(e.target.value)}
          />
        </div>

        {/* Dates */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="inv-date" required>Invoice Date</Label>
            <DateInput
              id="inv-date"
              value={date}
              onChange={(e) => handleDateChange(e.target.value)}
              aria-required="true"
              {...fieldA11y('inv', 'date', fieldErrors)}
            />
            <FieldError formId="inv" name="date" errors={fieldErrors} />
          </div>
          <div>
            <Label htmlFor="inv-due">Due Date</Label>
            <DateInput
              id="inv-due"
              value={dueDate}
              onChange={(e) => {
                dueTyped.current = Boolean(e.target.value);
                setDueDate(e.target.value);
              }}
              {...fieldA11y('inv', 'due', fieldErrors)}
            />
            <FieldError formId="inv" name="due" errors={fieldErrors} />
          </div>
        </div>

        {/* Terms (Terms list: Standard or Date-Driven) — picking one fills the due date */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="inv-terms">Terms</Label>
            <Select id="inv-terms" value={terms} onChange={(e) => handleTermsChange(e.target.value)}>
              <option value="">—</option>
              {withCurrentTerms(termsChoices, terms).map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </Select>
          </div>
          {/* Sales rep (Lists > Sales Rep): shown once the company has reps; a saved rep still shows. */}
          {(salesReps.length > 0 || salesRepId) && (
            <div>
              <Label htmlFor="inv-rep">Sales rep (optional)</Label>
              <Select id="inv-rep" value={salesRepId} onChange={(e) => setSalesRepId(e.target.value)}>
                <option value="">No rep</option>
                {salesReps
                  .filter((r) => r.isActive !== false || r.id === salesRepId)
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
              </Select>
            </div>
          )}
        </div>

        {/* Tax rate + class */}
        <div className="grid grid-cols-2 gap-3">
          {/* Hidden while "Charge sales tax" is off (QB removes tax from forms); an old document keeps its tax. */}
          {(prefs.company.salesTaxEnabled || taxRateId) ? (<div>
            <Label htmlFor="inv-taxrate">Sales Tax</Label>
            <Select
              id="inv-taxrate"
              value={taxRateId}
              onChange={(e) => setTaxRateId(e.target.value)}
            >
              <option value="">No tax</option>
              {/* Active items, plus the invoice's own item if it has been made inactive since. */}
              {taxItemChoices(taxRates, taxRateId).map((t) => (
                <option key={t.id} value={t.id}>
                  {taxItemLabel(t)}
                </option>
              ))}
            </Select>
          </div>) : <div />}
          {/* Class fields are hidden while "Use class tracking" is off (QB); a saved class still shows. */}
          {(prefs.company.classTrackingEnabled || classId) && (<div>
            <Label htmlFor="inv-class">Class <Help term="class" /></Label>
            <Select
              id="inv-class"
              value={classId}
              onChange={(e) => setClassId(e.target.value)}
            >
              <option value="">No class</option>
              {classes.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </Select>
          </div>)}
        </div>

        {/* Shipping + print/email queue (wave2 sales) */}
        <ShippingSection value={ship} onChange={setShip} shipTos={custDefaults?.shipTos} idPrefix="inv-ship" />

        {/* Custom fields (company-defined) */}
        {customFieldDefs.length > 0 && (
          <div className="grid grid-cols-2 gap-3">
            {customFieldDefs.map((f) => (
              <div key={f.name}>
                <Label htmlFor={`inv-cf-${f.name}`}>{f.name}</Label>
                <Input
                  id={`inv-cf-${f.name}`}
                  value={customValues[f.name] ?? ''}
                  onChange={(e) =>
                    setCustomValues((prev) => ({ ...prev, [f.name]: e.target.value }))
                  }
                  placeholder={f.name}
                />
              </div>
            ))}
          </div>
        )}

        {/* Line items */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <Label className="mb-0">Line Items</Label>
            <div className="flex items-center gap-3">
              <BarcodeScanInput onItem={addScannedItem} />
              <NewItemLink onClick={() => setItemAsk({ idx: null, name: '' })} />
              <button
                type="button"
                onClick={addLine}
                className="text-electric hover:text-electric/80 flex items-center gap-1 text-sm font-medium"
              >
                <PlusCircle className="h-4 w-4" /> Add line
              </button>
            </div>
          </div>
          {/* Line messages (each input points at its own message via aria-describedby). */}
          {Object.keys(fieldErrors)
            .filter((k) => k.startsWith('line-'))
            .map((k) => (
              <FieldError key={k} formId="inv" name={k} errors={fieldErrors} />
            ))}

          {/* Nothing on the Item List yet: offer to set the first item up right here. */}
          {items.length === 0 && <NoItemsPrompt what="invoice" onSetUp={() => setItemAsk({ idx: null, name: '' })} />}

          {/* Find-as-you-type item options shared by all line rows */}
          <datalist id="inv-item-options">
            {items.map((it) => {
              const typeTag = KIND_BADGES[it.type]?.label;
              const price = formatCurrency(it.salesPrice ?? '0');
              const detail =
                it.type === 'inventory'
                  ? `${price} · ${Number(it.quantityOnHand ?? 0)} on hand`
                  : typeTag
                    ? `${typeTag}${it.type === 'subtotal' ? '' : ` · ${price}`}`
                    : price;
              return (
                <option key={it.id} value={it.name}>
                  {it.unitOfMeasure ? `${detail} · per ${it.unitOfMeasure}` : detail}
                </option>
              );
            })}
          </datalist>

          <div className="rounded-lg border border-slate-200 overflow-hidden" onKeyDown={grid.onKeyDown}>
            {lines.map((line, idx) => {
              const kind = lineKind(line);
              const badge = line.itemType ? KIND_BADGES[line.itemType] : undefined;
              return (
              <div
                key={idx}
                data-grid-row
                className="px-3 py-2 border-b border-slate-100 last:border-b-0 space-y-2"
              >
                {/* Row 1: item lookup + description + service date (QB "Serviced") + remove */}
                <div className="grid grid-cols-[1fr_1.2fr_140px_28px] gap-2 items-center">
                  <Input
                    placeholder="Item (type to search)…"
                    list="inv-item-options"
                    value={line.itemName}
                    onChange={(e) => handleItemInput(idx, e.target.value)}
                    onBlur={(e) => {
                      // Leaving for another field offers to add the name. Leaving by pressing a
                      // button (Save, Cancel, Close) does not: that button's own answer comes
                      // first, and the line still says how to add the item.
                      const to = e.relatedTarget as HTMLElement | null;
                      if (to?.closest('button')) return;
                      if (!line.itemId && line.itemName.trim()) offerUnknownItem(idx);
                    }}
                    aria-label={`Line ${idx + 1} item`}
                    {...fieldA11y('inv', `line-${idx}-item`, fieldErrors)}
                    className={line.itemId ? 'border-electric/50' : undefined}
                  />
                  <Input
                    placeholder="Description"
                    value={line.description}
                    onChange={(e) => updateLine(idx, { description: e.target.value })}
                  />
                  <DateInput
                    aria-label={`Line ${idx + 1} service date`}
                    title="Serviced: the day this line's work was done (optional)"
                    value={line.serviceDate ?? ''}
                    disabled={kind === 'subtotal'}
                    onChange={(e) => updateLine(idx, { serviceDate: e.target.value })}
                  />
                  <button
                    type="button"
                    onClick={() => removeLine(idx)}
                    disabled={lines.length === 1}
                    className="text-navy/30 hover:text-red-500 disabled:opacity-20 transition-colors flex items-center justify-center"
                    aria-label="Remove line"
                  >
                    <MinusCircle className="h-4 w-4" />
                  </button>
                </div>
                {/* Row 2: qty, rate, job, sales tax code (QB "Tax" column, while sales tax is on), amount */}
                <div
                  className={`grid ${showTaxColumn ? 'grid-cols-[64px_84px_1fr_76px_76px]' : 'grid-cols-[64px_84px_1fr_76px]'} gap-2 items-center`}
                >
                  <AmountInput
                    placeholder="Qty"
                    aria-label={`Line ${idx + 1} quantity`}
                    {...fieldA11y('inv', `line-${idx}-qty`, fieldErrors)}
                    value={kind === 'subtotal' ? '' : line.quantity}
                    disabled={kind === 'subtotal' || (kind === 'discount' && line.discountPercent)}
                    onChange={(e) => updateLine(idx, { quantity: e.target.value })}
                  />
                  <AmountInput
                    placeholder={kind === 'discount' ? (line.discountPercent ? '%' : 'Amount') : 'Rate'}
                    aria-label={`Line ${idx + 1} ${kind === 'discount' ? 'discount' : 'rate'}`}
                    {...fieldA11y('inv', `line-${idx}-rate`, fieldErrors)}
                    value={kind === 'subtotal' ? '' : line.rate}
                    disabled={kind === 'subtotal'}
                    onChange={(e) => updateLine(idx, { rate: e.target.value, rateManual: true })}
                  />
                  <Select
                    value={line.jobId}
                    onChange={(e) => updateLine(idx, { jobId: e.target.value })}
                    aria-label="Customer:Job"
                  >
                    <option value="">No job</option>
                    {customerJobs.map((j) => (
                      <option key={j.id} value={j.id}>{j.name}</option>
                    ))}
                  </Select>
                  {showTaxColumn && (
                    <LineTaxCodeCell
                      row={line}
                      codes={taxCodes}
                      customer={customerTax}
                      label={`Line ${idx + 1} sales tax code`}
                      onChange={(p) => updateLine(idx, p)}
                    />
                  )}
                  <span className="text-right text-xs font-semibold text-navy/70 tabular-nums">
                    {formatCurrency((totals.amounts[idx] ?? 0).toFixed(2))}
                  </span>
                </div>
                {/* A name that is not on the Item List: add it without leaving the invoice. */}
                {!line.itemId && line.itemName.trim() && (
                  <div className="flex items-center gap-2 text-xs text-navy/60">
                    <span>&ldquo;{line.itemName.trim()}&rdquo; isn&apos;t on your Item List.</span>
                    <button
                      type="button"
                      onClick={() => setItemAsk({ idx, name: line.itemName.trim() })}
                      className="font-semibold text-electric hover:underline"
                    >
                      Add it as a new item
                    </button>
                  </div>
                )}
                {/* Advanced Inventory: site / bin / serial / lot for inventory items */}
                {kind === 'income' && line.itemId && (
                  <InventoryLineFields
                    adv={adv}
                    item={items.find((it) => it.id === line.itemId)}
                    quantity={line.quantity}
                    direction="out"
                    value={line.inv}
                    onChange={(inv) => updateLine(idx, { inv })}
                  />
                )}
                {kind === 'income' && (
                  <PriceSourceBadge
                    quote={quotes[idx]}
                    rate={line.rate}
                    onUseQuoted={(price) => updateLine(idx, { rate: String(Number(price)), rateManual: false })}
                  />
                )}
                {/* Row 3 (special types / UoM): badge + helpers */}
                {(badge || line.unitOfMeasure) && (
                  <div className="flex items-center gap-2 text-xs text-navy/50">
                    {badge && <Badge tone={badge.tone}>{badge.label}</Badge>}
                    {line.unitOfMeasure && <span>per {line.unitOfMeasure}</span>}
                    {kind === 'subtotal' && (
                      <span>Sum of the lines above — computed automatically.</span>
                    )}
                    {kind === 'payment' && <span>Reduces the balance due (Dr Undeposited Funds / Cr A/R).</span>}
                    {kind === 'sales_tax' && <span>Manual tax amount added to Sales Tax Payable.</span>}
                    {kind === 'discount' && (
                      <label className="flex items-center gap-1 select-none cursor-pointer">
                        <input
                          type="checkbox"
                          checked={line.discountPercent}
                          onChange={(e) =>
                            updateLine(idx, { discountPercent: e.target.checked, quantity: '1' })
                          }
                          className="accent-electric"
                        />
                        % of the lines above
                      </label>
                    )}
                  </div>
                )}
              </div>
              );
            })}
          </div>
        </div>

        {/* Billable time & costs (create mode, customer selected, anything unbilled) */}
        {!editing && billables && (billables.costs.length > 0 || billables.time.length > 0 || billableTrips.length > 0) && (
          <div>
            <div className="flex items-center justify-between mb-2">
              <Label className="mb-0">Add billable time &amp; costs</Label>
              <div className="flex items-center gap-1 text-xs text-navy/60">
                <span>Markup %</span>
                <Input
                  type="number"
                  min="0"
                  step="any"
                  placeholder="0"
                  value={markupPercent}
                  onChange={(e) => setMarkupPercent(e.target.value)}
                  className="w-16 py-1 text-xs"
                  aria-label="Markup percent on costs"
                />
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 divide-y divide-slate-100 max-h-48 overflow-y-auto">
              {billables.costs.map((c) => (
                <label
                  key={c.id}
                  className="flex items-center gap-2 px-3 py-2 text-xs cursor-pointer hover:bg-slate-50"
                >
                  <input
                    type="checkbox"
                    checked={selectedCostIds.has(c.id)}
                    onChange={() => toggleCost(c.id)}
                    className="accent-electric"
                  />
                  <Badge tone="neutral">{c.source === 'bill' ? 'Bill' : 'Expense'}</Badge>
                  <span className="text-navy/50">{c.date ? formatDate(c.date) : ''}</span>
                  <span className="flex-1 truncate text-navy/80">
                    {c.description ?? c.ref ?? 'Reimbursable cost'}
                  </span>
                  <span className="tabular-nums font-semibold text-navy/80">
                    {formatCurrency(billableCostTotal(c.amount, markupPercent).toFixed(2))}
                  </span>
                </label>
              ))}
              {billables.time.map((t) => (
                <label
                  key={t.id}
                  className="flex items-center gap-2 px-3 py-2 text-xs cursor-pointer hover:bg-slate-50"
                >
                  <input
                    type="checkbox"
                    checked={selectedTimeIds.has(t.id)}
                    onChange={() => toggleTime(t.id)}
                    className="accent-electric"
                  />
                  <Badge tone="info">Time</Badge>
                  <span className="text-navy/50">{t.date ? formatDate(t.date) : ''}</span>
                  <span className="flex-1 truncate text-navy/80">
                    {t.description ?? 'Time entry'} ({Number(t.hours)}h × {formatCurrency(t.rate)}
                    {t.rateSource === 'billing_rate_level' && t.rateLevelName ? `, ${t.rateLevelName} rate` : ''})
                  </span>
                  <span className="tabular-nums font-semibold text-navy/80">
                    {formatCurrency(t.amount)}
                  </span>
                </label>
              ))}
              {billableTrips.map((m) => (
                <label
                  key={m.id}
                  className="flex items-center gap-2 px-3 py-2 text-xs cursor-pointer hover:bg-slate-50"
                  data-billable-trip={m.id}
                >
                  <input
                    type="checkbox"
                    checked={selectedTripIds.has(m.id)}
                    onChange={() => toggleTrip(m.id)}
                    className="accent-electric"
                  />
                  <Badge tone="info">Mileage</Badge>
                  <span className="text-navy/50">{m.date ? formatDate(m.date) : ''}</span>
                  <span className="flex-1 truncate text-navy/80">
                    {m.description ?? 'Mileage'} ({Number(m.miles)} mi × {formatCurrency(m.rate)}, {m.itemName})
                  </span>
                  <span className="tabular-nums font-semibold text-navy/80">
                    {formatCurrency(m.amount)}
                  </span>
                </label>
              ))}
            </div>
            {hasBillablesSelected && (
              <p className="mt-1 text-xs text-navy/50">
                {selectedBillableCount} billable item
                {selectedBillableCount !== 1 ? 's' : ''} selected —{' '}
                {formatCurrency(billablesAmount.toFixed(2))} will be added to this invoice.
              </p>
            )}
          </div>
        )}

        {/* Discount */}
        <div>
          <Label>Discount</Label>
          <div className="flex gap-2">
            {/* Type toggle */}
            <div className="flex rounded-lg border border-slate-200 overflow-hidden shrink-0">
              <button
                type="button"
                onClick={() => setDiscountType('amount')}
                className={`px-3 py-2 text-xs font-semibold transition-colors ${
                  discountType === 'amount'
                    ? 'bg-electric text-white'
                    : 'bg-white text-navy/60 hover:bg-slate-50'
                }`}
              >
                $
              </button>
              <button
                type="button"
                onClick={() => setDiscountType('percent')}
                className={`px-3 py-2 text-xs font-semibold transition-colors ${
                  discountType === 'percent'
                    ? 'bg-electric text-white'
                    : 'bg-white text-navy/60 hover:bg-slate-50'
                }`}
              >
                %
              </button>
            </div>
            <AmountInput
              id="inv-discount"
              placeholder={discountType === 'percent' ? '0' : '0.00'}
              value={discount}
              onChange={(e) => setDiscount(e.target.value)}
            />
          </div>
          {discountType === 'percent' && discount && (
            <p className="mt-1 text-xs text-navy/50">
              = {formatCurrency(totals.discount.toFixed(2))} off
            </p>
          )}
        </div>

        {/* Foreign currency (optional) — A2: only while Preferences > Multiple Currencies is on. */}
        {(prefs.company.multiCurrencyEnabled || currency) && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="inv-currency">Currency (optional)</Label>
            <Input
              id="inv-currency"
              placeholder="e.g. EUR"
              maxLength={3}
              value={currency}
              onChange={(e) => setCurrency(e.target.value.toUpperCase())}
            />
          </div>
          <div>
            <Label htmlFor="inv-fx">Exchange Rate</Label>
            <Input
              id="inv-fx"
              placeholder="1.00"
              type="number"
              min="0.0001"
              step="any"
              value={exchangeRate}
              disabled={!currency}
              onChange={(e) => setExchangeRate(e.target.value)}
            />
          </div>
        </div>
        )}

        {/* Retainage (contractors): part of the total held back until the work is accepted */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="inv-retainage">
              Retainage % <span className="font-normal text-navy/50">(optional)</span>
            </Label>
            <Input
              id="inv-retainage"
              type="number"
              min="0"
              max="100"
              step="any"
              placeholder="e.g. 10"
              value={retainagePercent}
              onChange={(e) => setRetainagePercent(e.target.value)}
            />
          </div>
          <p className="self-end pb-2 text-xs text-navy/50">
            The held amount isn&apos;t due yet. Bill it later from{' '}
            <Link href="/invoices/retainage" className="text-electric hover:underline">Retainage</Link>.
          </p>
        </div>

        {/* QB "Customer Message" under the lines: printed on the invoice. */}
        <CustomerMessageField
          id="inv-message"
          value={customerMessageId}
          onChange={setCustomerMessageId}
          messages={customerMessages}
        />

        {!isVoidReadOnly && (
          <EntryGuardrailsBanner
            warnings={guardrails.warnings}
            onDismiss={guardrails.dismiss}
            onInspectEntry={(id) => setInspectEntryId(id)}
          />
        )}

        {/* Live totals (incl. tax) */}
        <div className="rounded-lg bg-navy/5 px-4 py-3 space-y-1">
          <div className="flex items-center justify-between text-sm text-navy/60">
            <span>Subtotal</span>
            <span className="tabular-nums">{formatCurrency(totals.subtotal.toFixed(2), currency || 'USD')}</span>
          </div>
          {totals.discount > 0 && (
            <div className="flex items-center justify-between text-sm text-navy/60">
              <span>Discount</span>
              <span className="tabular-nums">-{formatCurrency(totals.discount.toFixed(2), currency || 'USD')}</span>
            </div>
          )}
          <div className="flex items-center justify-between text-sm text-navy/60">
            <span>Sales Tax{selectedRate && chargedRate ? ` (${(parseFloat(chargedRate) * 100).toFixed(2)}%)` : ''}</span>
            <span className="tabular-nums">{formatCurrency(totals.tax.toFixed(2), currency || 'USD')}</span>
          </div>
          <div className="flex items-center justify-between border-t border-navy/10 pt-1">
            <span className="text-sm font-semibold text-navy/70">
              Total{currency ? ` (${currency})` : ''}
            </span>
            <span className="text-lg font-bold text-navy tabular-nums">
              {formatCurrency(totals.total.toFixed(2), currency || 'USD')}
            </span>
          </div>
          {retainageHeld > 0 && (
            <>
              <div className="flex items-center justify-between text-sm text-navy/60">
                <span>Retainage held ({Number(retainagePercent)}%)</span>
                <span className="tabular-nums">
                  -{formatCurrency(retainageHeld.toFixed(2), currency || 'USD')}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-navy/70">Due now</span>
                <span className="text-base font-bold text-navy tabular-nums">
                  {formatCurrency(totals.dueNow.toFixed(2), currency || 'USD')}
                </span>
              </div>
            </>
          )}
          {totals.payments > 0 && (
            <>
              <div className="flex items-center justify-between text-sm text-navy/60">
                <span>Less payments received</span>
                <span className="tabular-nums">
                  -{formatCurrency(totals.payments.toFixed(2), currency || 'USD')}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-navy/70">Balance Due</span>
                <span className="text-base font-bold text-navy tabular-nums">
                  {formatCurrency(totals.balanceDue.toFixed(2), currency || 'USD')}
                </span>
              </div>
            </>
          )}
        </div>
      </div>
      {open && (
        <AttachmentPanel className="mt-4" entityType="invoice" entityId={editing?.id} />
      )}
      <EntryDetailModal entryId={inspectEntryId} back="/invoices" onClose={() => setInspectEntryId(null)} />
    </Modal>
    <ItemQuickAddModal
      open={itemAsk !== null}
      name={itemAsk?.name ?? ''}
      firstItem={items.length === 0}
      salesTaxOn={prefs.company.salesTaxEnabled}
      onClose={() => setItemAsk(null)}
      onCreated={placeNewItem}
    />
    </>
  );
}

/**
 * Open a saved invoice as a PDF in its own window (the viewer there prints it), with the form
 * template picked ('' or none = the invoice default template). False when the window could not be
 * opened (a browser that blocks pop-ups).
 */
function openInvoicePdf(id: string, templateId?: string): boolean {
  const query = templateId ? `?templateId=${encodeURIComponent(templateId)}` : '';
  return window.open(`/api/invoices/${id}/pdf${query}`, '_blank') !== null;
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

function InvoicesPageContent() {
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [taxRates, setTaxRates] = useState<TaxRate[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [customFieldDefs, setCustomFieldDefs] = useState<CustomFieldDef[]>([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | InvoiceStatus>('all');

  // Edit state — the full invoice (with lines) being edited.
  const [editTarget, setEditTarget] = useState<InvoiceDetail | null>(null);
  /** Remounts the invoice form: Revert / Clear, and moving to another invoice (Previous / Next). */
  const [formKey, setFormKey] = useState(0);
  const [loadingEditId, setLoadingEditId] = useState<string | null>(null);

  // Void state
  const [voidTarget, setVoidTarget] = useState<Invoice | null>(null);
  const [voiding, setVoiding] = useState(false);

  // Post (pending → posted) state
  const [postTarget, setPostTarget] = useState<Invoice | null>(null);
  const postLimit = useCreditLimitConfirm();
  const [posting, setPosting] = useState(false);

  /** Save & Print saved an invoice whose print window was held back: offered again on a button. */
  const [printReady, setPrintReady] = useState<{ id: string; number: string } | null>(null);

  // Email state
  const [emailConfigured, setEmailConfigured] = useState(true);
  /** Email is set up in the file, but its password was typed on another computer (F55-05). */
  const [emailPasswordNotHere, setEmailPasswordNotHere] = useState(false);
  const [emailTarget, setEmailTarget] = useState<Invoice | null>(null);
  const [emailTo, setEmailTo] = useState('');
  const [emailing, setEmailing] = useState(false);

  // Form templates (Templates): Print and Email offer the company's invoice templates (F36-06).
  // null while loading; none means the invoice default (or the built-in layout) is all there is.
  const [invoiceTemplates, setInvoiceTemplates] = useState<FormTemplateOption[] | null>(null);
  const [templateId, setTemplateId] = useState('');
  const [printTarget, setPrintTarget] = useState<Invoice | null>(null);
  useEffect(() => {
    let live = true;
    void loadFormTemplates('invoice').then((rows) => {
      if (live) setInvoiceTemplates(rows);
    });
    return () => {
      live = false;
    };
  }, []);

  /** PDF on a row: with no templates to choose from it opens at once (inside the click, so no pop-up blocker holds it back). */
  function printInvoice(inv: Invoice) {
    if (invoiceTemplates !== null && invoiceTemplates.length === 0) {
      openInvoicePdf(inv.id);
      return;
    }
    setTemplateId('');
    setPrintTarget(inv);
  }

  const customerMap = Object.fromEntries(customers.map((c) => [c.id, c.displayName]));

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const [invList, custList, emailStatus, itemList, rateList, classList, jobList] =
        await Promise.all([
          api.get<Invoice[]>('/api/invoices'),
          api.get<Customer[]>('/api/customers'),
          api.get<{ configured: boolean; passwordNotHere?: boolean }>('/api/email/status'),
          api.get<{ items: Item[] }>('/api/items'),
          // Inactive items too: an edited invoice still shows (and taxes at) its saved item.
          api.get<TaxRate[]>('/api/tax-rates?includeInactive=true'),
          api.get<ClassRow[]>('/api/classes'),
          api.get<Job[]>('/api/jobs'),
        ]);
      setInvoices(invList);
      setCustomers(custList);
      setEmailConfigured(emailStatus.configured);
      setEmailPasswordNotHere(!emailStatus.configured && emailStatus.passwordNotHere === true);
      setItems(itemList.items ?? []);
      setTaxRates(rateList);
      setClasses(classList);
      setJobs(jobList);
    } catch (err: unknown) {
      toastError(err, 'Failed to load invoices.');
    } finally {
      setLoading(false);
    }
    // Custom field definitions are optional — never block the page on them.
    try {
      const res = await api.get<{ fields: CustomFieldDef[] }>('/api/invoices/custom-fields');
      setCustomFieldDefs(res.fields ?? []);
    } catch {
      setCustomFieldDefs([]);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Ctrl+I / Quick Actions navigate here with ?new=1 — open the create modal.
  /** ?new=1&job=<id> (Customer Center job rows): the new invoice starts on that Customer:Job. */
  const [startJobId, setStartJobId] = useState<string | null>(null);
  useNewParam(() => {
    setEditTarget(null);
    setStartJobId(new URLSearchParams(window.location.search).get('job'));
    setShowNew(true);
  });
  // cmdbar: the command bar opens a NEW invoice filled in for the user to review and save.
  const [prefill, setPrefill] = useState<FormPrefill | null>(null);
  usePrefill('invoice', (p) => {
    setEditTarget(null);
    setPrefill(p);
    setShowNew(true);
  });

  // Global search / Audit Trail / Transaction Log (?focus=<id>) opens the invoice directly (and highlights its row).
  const [focusedId, setFocusedId] = useState<string | null>(null);
  useFocusId(true, (id) => {
    setFocusedId(id);
    document
      .getElementById(`invoice-row-${id}`)
      ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    void handleEdit({ id } as Invoice);
  });

  // QuickZoom from a report line (/reports/open → ?open=<id>): open that invoice.
  useOpenParam((id) => void handleEdit({ id } as Invoice), !loading);

  // Opening one invoice and then another before the first has arrived: only the last one asked
  // for fills the form (lib/latestRequest.ts). A slow answer for the first used to replace it.
  const openGate = useRef(createLatestGate());

  async function handleEdit(inv: Invoice) {
    const isLatest = openGate.current.begin();
    setLoadingEditId(inv.id);
    try {
      const detail = await api.get<InvoiceDetail>(`/api/invoices/${inv.id}`);
      if (!isLatest()) return;
      setEditTarget(detail);
    } catch (err: unknown) {
      if (isLatest()) toastError(err, 'Failed to load invoice.');
    } finally {
      if (isLatest()) setLoadingEditId(null);
    }
  }

  // QB Previous / Next: invoices in date and number order (Previous from a new form opens the latest).
  const navOrder = useMemo(
    () => [...invoices].sort((a, b) => a.date.localeCompare(b.date) || a.invoiceNumber - b.invoiceNumber),
    [invoices],
  );
  const navIndex = editTarget ? navOrder.findIndex((i) => i.id === editTarget.id) : -1;
  const navPrev = editTarget ? (navIndex > 0 ? navOrder[navIndex - 1] : null) : navOrder[navOrder.length - 1] ?? null;
  const navNext = editTarget && navIndex >= 0 && navIndex < navOrder.length - 1 ? navOrder[navIndex + 1] : null;
  async function goToInvoice(inv: Invoice) {
    const isLatest = openGate.current.begin();
    setLoadingEditId(null);
    try {
      const detail = await api.get<InvoiceDetail>(`/api/invoices/${inv.id}`);
      if (!isLatest()) return;
      setEditTarget(detail);
      setShowNew(false);
      setPrefill(null);
      setFormKey((k) => k + 1);
    } catch (err: unknown) {
      if (isLatest()) toastError(err, 'Failed to load invoice.');
    }
  }

  async function handleVoid() {
    if (!voidTarget) return;
    setVoiding(true);
    try {
      await api.del(`/api/invoices/${voidTarget.id}`);
      toast(`Invoice #${voidTarget.refNumber || voidTarget.invoiceNumber} voided.`, 'success');
      setVoidTarget(null);
      fetchData();
    } catch (err: unknown) {
      toastError(err, 'Failed to void invoice.');
    } finally {
      setVoiding(false);
    }
  }

  async function handlePost() {
    if (!postTarget) return;
    setPosting(true);
    try {
      const posted = await postLimit.run((override, allowOverBilling) =>
        api.post(`/api/invoices/${postTarget.id}/post`, { overrideCreditLimit: override, allowOverBilling }),
      );
      if (posted === undefined) return;
      toast(`Invoice #${postTarget.refNumber || postTarget.invoiceNumber} posted to the GL.`, 'success');
      setPostTarget(null);
      fetchData();
    } catch (err: unknown) {
      toastError(err, 'Failed to post invoice.');
    } finally {
      setPosting(false);
    }
  }

  async function handleEmail() {
    if (!emailTarget) return;
    setEmailing(true);
    try {
      const body: { to?: string; templateId?: string } = {};
      if (emailTo) body.to = emailTo;
      if (templateId) body.templateId = templateId;
      await api.post(`/api/invoices/${emailTarget.id}/email`, body);
      toast(`Invoice #${emailTarget.refNumber || emailTarget.invoiceNumber} emailed successfully.`, 'success');
      setEmailTarget(null);
      setEmailTo('');
    } catch (err: unknown) {
      toastError(err, 'Failed to send email.');
    } finally {
      setEmailing(false);
    }
  }

  const visibleInvoices =
    statusFilter === 'all' ? invoices : invoices.filter((i) => i.status === statusFilter);
  const pendingCount = invoices.filter((i) => i.status === 'draft').length;

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Invoices"
        icon={FileText}
        action={
          <div className="flex items-center gap-2">
            <Select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | InvoiceStatus)}
              aria-label="Filter by status"
              className="w-36"
            >
              <option value="all">All statuses</option>
              <option value="draft">Pending{pendingCount > 0 ? ` (${pendingCount})` : ''}</option>
              <option value="open">Open</option>
              <option value="partial">Partial</option>
              <option value="paid">Paid</option>
              <option value="void">Void</option>
            </Select>
            <Link href="/invoices/batch" className="text-sm font-semibold text-electric hover:underline px-2">
              Batch invoicing
            </Link>
            <Link href="/invoices/statement-charges" className="text-sm font-semibold text-electric hover:underline px-2">
              Statement charges
            </Link>
            <Link href="/invoices/retainage" className="text-sm font-semibold text-electric hover:underline px-2">
              Retainage
            </Link>
            <Link href="/invoices/send-forms" className="text-sm font-semibold text-electric hover:underline px-2">
              Print / send forms
            </Link>
            <Button onClick={() => setShowNew(true)}>
              <Plus className="h-4 w-4" /> New Invoice
            </Button>
          </div>
        }
      />

      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-20 text-navy/40">
            <Spinner className="h-6 w-6" />
          </div>
        ) : visibleInvoices.length === 0 ? (
          <EmptyState
            icon={FileText}
            title={statusFilter === 'all' ? 'No invoices yet' : `No ${statusLabel(statusFilter as InvoiceStatus).toLowerCase()} invoices`}
            message={
              statusFilter === 'all'
                ? 'An invoice bills a customer who will pay you later. Create one, then use Receive Payments when the money arrives.'
                : 'Try a different status filter.'
            }
            action={
              statusFilter === 'all' ? (
                <Button onClick={() => setShowNew(true)}>
                  <Plus className="h-4 w-4" /> New Invoice
                </Button>
              ) : undefined
            }
          />
        ) : (
          <Table>
            <thead>
              <Tr>
                <Th>Invoice #</Th>
                <Th>Customer</Th>
                <Th>Date</Th>
                <Th>Due Date</Th>
                <Th numeric>Total</Th>
                <Th numeric>Balance Due</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </Tr>
            </thead>
            <tbody>
              {visibleInvoices.map((inv) => {
                const overdue =
                  (inv.status === 'open' || inv.status === 'partial') &&
                  !!inv.dueDate &&
                  // Calendar days (the due date is UTC midnight): overdue only after the due day.
                  inv.dueDate.slice(0, 10) < todayISO();
                return (
                <RowDropAttachTr
                  key={inv.id}
                  id={`invoice-row-${inv.id}`}
                  entityType="invoice"
                  entityId={inv.id}
                  attachLabel={`Invoice #${inv.refNumber ?? inv.invoiceNumber}`}
                  data-source-ref={`invoice:${inv.id}`}
                  data-row-open=""
                  onDoubleClick={() => void handleEdit(inv)}
                  className={`transition-colors hover:bg-electric/[.04] cursor-pointer${inv.id === focusedId ? ' bg-electric/10' : ''}`}
                >
                  <Td className="font-semibold text-navy">
                    #{inv.refNumber ?? inv.invoiceNumber}
                    {inv.isStatementCharge && (
                      <span className="ml-2 align-middle">
                        <Badge tone="neutral">Statement charge</Badge>
                      </span>
                    )}
                  </Td>
                  <Td>{customerMap[inv.customerId] ?? '—'}</Td>
                  <Td className="text-navy/70">{formatDate(inv.date)}</Td>
                  <Td className="text-navy/70">{formatDate(inv.dueDate)}</Td>
                  <Td numeric className="font-medium">
                    {formatCurrency(inv.total)}
                  </Td>
                  <Td numeric className="font-medium">
                    {formatCurrency(inv.balanceDue)}
                  </Td>
                  <Td>
                    <Badge tone={inv.status === 'draft' ? 'warning' : overdue ? 'overdue' : inv.status}>
                      {overdue ? 'Overdue' : statusLabel(inv.status)}
                    </Badge>
                  </Td>
                  <Td className="text-right">
                    <span className="inline-flex items-center gap-1">
                      {inv.status === 'draft' && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setPostTarget(inv)}
                          className="text-emerald hover:bg-emerald/10"
                          title="Post this pending invoice to the GL"
                        >
                          <Send className="h-3.5 w-3.5" /> Post
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => printInvoice(inv)}
                        title="Open as a PDF to print or save"
                      >
                        <Download className="h-3.5 w-3.5" /> PDF
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => window.open(`/api/invoices/${inv.id}/packing-slip`, '_blank')}
                        title="View packing slip (quantities only, no prices)"
                      >
                        <Package className="h-3.5 w-3.5" /> Packing Slip
                      </Button>
                      {canEditInvoice(inv.status) && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleEdit(inv)}
                          loading={loadingEditId === inv.id}
                          title={
                            inv.status === 'draft'
                              ? 'Edit pending invoice (nothing posted yet)'
                              : 'Edit invoice (re-posts the GL entry)'
                          }
                        >
                          <Pencil className="h-3.5 w-3.5" /> Edit
                        </Button>
                      )}
                      {!canEditInvoice(inv.status) && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleEdit(inv)}
                          loading={loadingEditId === inv.id}
                          title="View voided invoice (read-only)"
                        >
                          <Eye className="h-3.5 w-3.5" /> View
                        </Button>
                      )}
                      {inv.status !== 'void' && inv.status !== 'draft' && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => { setEmailTarget(inv); setEmailTo(''); setTemplateId(''); }}
                          title={
                            emailConfigured
                              ? 'Email invoice'
                              : emailPasswordNotHere
                                ? 'Type the mail password on this computer first'
                                : 'Email not configured'
                          }
                        >
                          <Mail className="h-3.5 w-3.5" /> Email
                        </Button>
                      )}
                      {inv.status !== 'void' && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setVoidTarget(inv)}
                          className="text-red-500 hover:bg-red-50"
                          title={inv.status === 'draft' ? 'Discard pending invoice' : 'Void invoice'}
                        >
                          <Trash2 className="h-3.5 w-3.5" /> {inv.status === 'draft' ? 'Discard' : 'Void'}
                        </Button>
                      )}
                    </span>
                  </Td>
                </RowDropAttachTr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Summary footer */}
      {invoices.length > 0 && !loading && (
        <div className="mt-4 flex gap-6 text-sm text-navy/50">
          <span>
            {invoices.length} invoice{invoices.length !== 1 ? 's' : ''}
          </span>
          <span>
            Open:{' '}
            <span className="font-semibold text-navy/70">
              {invoices.filter((i) => i.status === 'open' || i.status === 'partial').length}
            </span>
          </span>
          {pendingCount > 0 && (
            <span>
              Pending:{' '}
              <span className="font-semibold text-navy/70">{pendingCount}</span>
            </span>
          )}
          <span>
            Total outstanding:{' '}
            <span className="font-semibold text-navy/70">
              {formatCurrency(
                invoices
                  .filter((i) => i.status !== 'void' && i.status !== 'draft')
                  .reduce((s, i) => s + Number(i.balanceDue), 0)
                  .toFixed(2),
              )}
            </span>
          </span>
        </div>
      )}

      <InvoiceModal
        key={formKey}
        open={showNew || !!editTarget}
        editing={editTarget}
        startJobId={startJobId}
        nav={
          <TransactionNav
            sourceRef={editTarget && editTarget.status !== 'draft' ? `invoice:${editTarget.id}` : null}
            onPrevious={navPrev ? () => void goToInvoice(navPrev) : null}
            onNext={navNext ? () => void goToInvoice(navNext) : null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`${formKey}:${editTarget?.id ?? 'new'}`}
          />
        }
        onClose={() => { setShowNew(false); setEditTarget(null); setPrefill(null); setStartJobId(null); }}
        prefill={editTarget ? null : prefill}
        customers={customers}
        onCustomerAdded={(c) => setCustomers((prev) => [...prev, c])}
        items={items}
        onItemAdded={(it) => setItems((prev) => (prev.some((p) => p.id === it.id) ? prev : [...prev, it]))}
        onPrintBlocked={(id, number) => setPrintReady({ id, number })}
        taxRates={taxRates}
        classes={classes}
        jobs={jobs}
        customFieldDefs={customFieldDefs}
        onSaved={fetchData}
      />

      <ConfirmDialog
        open={!!voidTarget}
        title={voidTarget?.status === 'draft' ? 'Discard Pending Invoice' : 'Void Invoice'}
        message={
          voidTarget?.status === 'draft' ? (
            <>
              Discard pending <strong>Invoice #{voidTarget?.refNumber || voidTarget?.invoiceNumber}</strong>? Nothing was
              posted to the GL, so this just marks the draft void.
            </>
          ) : (
            <>
              Are you sure you want to void{' '}
              <strong>Invoice #{voidTarget?.refNumber || voidTarget?.invoiceNumber}</strong>? This will reverse the GL
              entry and cannot be undone.
            </>
          )
        }
        confirmLabel={voidTarget?.status === 'draft' ? 'Discard' : 'Void Invoice'}
        tone="danger"
        loading={voiding}
        onConfirm={handleVoid}
        onClose={() => setVoidTarget(null)}
      />

      <ConfirmDialog
        open={!!postTarget}
        title="Post Pending Invoice"
        message={
          <>
            Post <strong>Invoice #{postTarget?.refNumber || postTarget?.invoiceNumber}</strong> to the general ledger? This
            records A/R and income (and relieves inventory) as of the invoice date. The fiscal
            period is checked now.
          </>
        }
        confirmLabel="Post Invoice"
        loading={posting}
        onConfirm={handlePost}
        onClose={() => setPostTarget(null)}
      />

      {/* Save & Print, when the browser held the print window back: one click opens the PDF. */}
      <Modal
        open={!!printReady}
        onClose={() => setPrintReady(null)}
        title={`Invoice${printReady?.number ? ` #${printReady.number}` : ''} is saved`}
        confirmChanges={false}
        footer={
          <>
            <Button variant="secondary" onClick={() => setPrintReady(null)}>
              Not now
            </Button>
            <Button
              data-shortcut="print"
              onClick={() => {
                if (printReady) openInvoicePdf(printReady.id);
                setPrintReady(null);
              }}
            >
              <Printer className="h-4 w-4" /> Open to print
            </Button>
          </>
        }
      >
        <p className="text-sm text-navy/70">
          Your browser held back the print window. Open the invoice as a PDF to print it for mailing. You can
          also print it later with <span className="font-semibold">PDF</span> on the invoice list.
        </p>
      </Modal>

      {/* Email Invoice Modal */}
      <Modal
        open={!!emailTarget}
        onClose={() => { setEmailTarget(null); setEmailTo(''); }}
        title={`Email Invoice #${emailTarget?.refNumber || emailTarget?.invoiceNumber || ''}`}
        footer={
          <>
            <Button variant="secondary" onClick={() => { setEmailTarget(null); setEmailTo(''); }} disabled={emailing}>
              Cancel
            </Button>
            <Button onClick={handleEmail} loading={emailing} disabled={!emailConfigured}>
              Send Email
            </Button>
          </>
        }
      >
        {!emailConfigured && (
          <div className="mb-4 rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-800">
            {emailPasswordNotHere ? (
              // Set up on another computer (or a restored copy): only the password must be typed here.
              <>
                <strong>Type the mail password on this computer.</strong> The mail server is set up, but its
                password is kept on the computer where it was typed. Type it once under{' '}
                <a href="/settings?tab=sendForms" className="font-semibold underline">
                  Preferences &gt; Send Forms
                </a>{' '}
                and save, then send the invoice.
              </>
            ) : (
              <>
                <strong>Email is not set up yet.</strong> Add your mail server under{' '}
                <a href="/settings?tab=sendForms" className="font-semibold underline">
                  Preferences &gt; Send Forms
                </a>{' '}
                (or ask whoever may set up email), then send the invoice.
              </>
            )}
          </div>
        )}
        <div>
          <Label htmlFor="email-to">Recipient Email</Label>
          <Input
            id="email-to"
            type="email"
            placeholder="Leave blank to use customer email on file"
            value={emailTo}
            onChange={(e) => setEmailTo(e.target.value)}
            disabled={emailing}
            autoFocus
          />
          <p className="mt-1 text-xs text-navy/50">
            The invoice PDF will be attached to the email.
          </p>
        </div>
        {invoiceTemplates && invoiceTemplates.length > 0 && (
          <div className="mt-3">
            <TemplateSelect id="inv-email-tpl" templates={invoiceTemplates} value={templateId} onChange={setTemplateId} />
          </div>
        )}
      </Modal>

      {/* Print (PDF on a row) when the company has invoice templates: pick one, then open the PDF. */}
      <Modal
        open={!!printTarget}
        onClose={() => setPrintTarget(null)}
        title={`Print Invoice #${printTarget?.refNumber || printTarget?.invoiceNumber || ''}`}
        confirmChanges={false}
        footer={
          <>
            <Button variant="secondary" onClick={() => setPrintTarget(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (printTarget) openInvoicePdf(printTarget.id, templateId);
                setPrintTarget(null);
              }}
            >
              <Printer className="h-4 w-4" /> Open to print
            </Button>
          </>
        }
      >
        <TemplateSelect id="inv-print-tpl" templates={invoiceTemplates ?? []} value={templateId} onChange={setTemplateId} />
        <p className="mt-2 text-xs text-navy/50">The invoice opens as a PDF to print or save.</p>
      </Modal>
      {postLimit.dialog}
    </main>
  );
}

export default function InvoicesPage() {
  return (
    <Suspense fallback={null}>
      <InvoicesPageContent />
    </Suspense>
  );
}
