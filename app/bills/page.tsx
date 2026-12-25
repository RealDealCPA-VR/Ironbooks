'use client';

import { Suspense, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { createLatestGate } from '@/lib/latestRequest';
import Link from 'next/link';
import { Banknote, Columns2, Eye, Pencil, Plus, Receipt, Trash2, Upload } from 'lucide-react';
import {
  AmountInput,
  Button,
  Card,
  ConfirmDialog,
  DateInput,
  EmptyState,
  Input,
  Select,
  Label,
  Badge,
  Spinner,
  Table,
  Th,
  Td,
  Modal,
  PageHeader,
  toast, toastError,
  useGridKeys,
} from '@/components/ui';
import { Help } from '@/components/Help';
import { TypeaheadSelect } from '@/components/TypeaheadSelect';
import { AccountSelect } from '@/components/AccountSelect';
import { NameField } from '@/components/NameField';
import type { TypeaheadChoice } from '@/lib/typeahead';
import { api } from '@/lib/client';
import { useFocusId, useNewParam } from '@/lib/useFocusParam';
import { useOpenParam } from '@/lib/useOpenParam';
import { todayISO } from '@/lib/dates';
import { fetchVendorPrefill, PREFILL_SOURCE_LABEL } from '@/lib/aiClient';
import {
  BarcodeScanInput,
  InventoryLineFields,
  type InvDetail,
  invFromLine,
  inventoryLinePayload,
  useAdvancedInventory,
} from '@/components/inventory/AdvancedInventory';
import { formatCurrency } from '@/lib/money';
import { useBilledLinesWarning } from '@/lib/billedLines';
import { formatDate } from '@/lib/utils';
import {
  TERMS_CHOICES,
  type PurchaseVendor,
  vendorPrefillAccountIds,
} from '@/lib/purchasesClient';
import { useErrorFixes } from '@/components/ErrorFixPanel';
import { FieldError, fieldA11y, focusFirstError } from '@/components/FieldError';
import { getPath, missingClassCheck, missingClassFixes, parseLinePath, type ErrorFix } from '@/lib/errorFixes';
import { amountMessage, collectErrors, dateMessage, requiredMessage, type FieldErrors } from '@/lib/fieldValidation';

/** Body sent to /api/bills (fix patches address its paths, e.g. "billNumber", "lines.0.accountId"). */
type BillBody = Record<string, unknown>;
// wave2 prefs: Preferences-driven defaults/warnings, memorize (Ctrl+M), attachments
import { usePreferences } from '@/lib/usePreferences';
import { classWarningApplies, confirmTransactionDate } from '@/lib/formPrefs';
import { fetchDueDateForTerms, useTermsChoices, withCurrentTerms } from '@/lib/termsClient';
import MemorizeButton from '@/components/MemorizeButton';
import { memorizedBillTemplate } from '@/lib/purchaseMemorize';
import { TransactionNav, compareDocNumbers } from '@/components/TransactionNav';
import type Decimal from 'decimal.js';
import { billItemLineAmount, sumLineAmounts, typedLineAmount } from '@/lib/purchaseLineMath';
import { recallNote, useSmartDefaults } from '@/lib/useSmartDefaults';
import { billRowFromRecall, lineClassOverride } from '@/lib/smartDefaults';
import AttachmentPanel, { type AttachmentInfo, uploadFiles } from '@/components/AttachmentPanel';
import EntryDetailModal from '@/components/EntryDetailModal';
import { EntryGuardrailsBanner } from '@/components/EntryGuardrailsBanner';
import { RowDropAttachTr } from '@/components/RowDropAttach';
import { useEntryGuardrails } from '@/lib/useEntryGuardrails';
import SplitDocumentViewer, { detectDocumentKind } from '@/components/SplitDocumentViewer';
// Drag a vendor's bill onto a new bill: read it (OCR + AI) and fill the form for review.
import DocumentDropZone, { type DocumentReading } from '@/components/DocumentDropZone';
import { matchTermsChoice } from '@/lib/documents/parse';
// cmdbar: forms accept a prefill from the Ctrl+K command bar.
import { usePrefill } from '@/lib/commands/usePrefill';
import { SaveAndNewButton } from '@/components/FormShortcuts';
import { useReturnTarget } from '@/lib/useReturnTarget';
import SaveAndReturnButton from '@/components/SaveAndReturnButton';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Bill {
  id: string;
  vendorId: string;
  billNumber: string | null;
  date: string;
  dueDate: string | null;
  total: string;
  amountPaid: string;
  amountCredited: string;
  balanceDue: string;
  status: 'open' | 'partial' | 'paid' | 'void';
  memo: string | null;
  terms?: string | null;
  classId?: string | null;
  currency?: string | null;
  exchangeRate?: string | null;
}

interface BillDetailLine {
  id: string;
  accountId: string;
  itemId: string | null;
  description: string | null;
  quantity: string;
  amount: string;
  /** Stored as the line's own class, or the bill's class when the line had none. */
  classId?: string | null;
  /** Billable customer (+ job) for invoice passthrough. */
  customerId?: string | null;
  jobId?: string | null;
  // Advanced Inventory detail (present only when stored for the line)
  siteId?: string | null;
  binId?: string | null;
  serialNumbers?: string[] | null;
  lotNumber?: string | null;
  lotExpiration?: string | null;
}

/** A bill can be edited while nothing has been applied against it. */
function isEditable(bill: Bill): boolean {
  return (
    bill.status !== 'void' &&
    Number(bill.amountPaid) === 0 &&
    Number(bill.amountCredited) === 0
  );
}

type Vendor = PurchaseVendor;

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
}

interface ClassRow {
  id: string;
  name: string;
}

interface CustomerRow {
  id: string;
  displayName: string;
}

interface Item {
  id: string;
  name: string;
  type: 'service' | 'inventory' | 'non_inventory' | 'bundle';
  purchaseCost: string | null;
  quantityOnHand: string | null;
  trackingMode?: string | null;
}

type LineMode = 'expense' | 'item';

interface LineRow {
  mode: LineMode;
  // Expense-mode fields
  accountId: string;
  amount: string;
  // Item-mode fields (QB "Items tab")
  itemId: string;
  quantity: string;
  unitCost: string;
  // Shared
  description: string;
  /** The line's own class ('' = the bill's class). */
  classId: string;
  /** Billable customer ('' = not billable) and its job (kept from recall / edit). */
  customerId: string;
  jobId: string;
  /** Advanced Inventory: receiving site / bin / serials / lot (inventory item lines). */
  inv?: InvDetail;
  /**
   * Item lines loaded for edit: the stored amount and the quantity / unit cost shown for it.
   * The shown unit cost is rounded (amount / qty), so while they are untouched the line saves
   * (and displays) the stored amount instead of qty x rounded cost.
   */
  loaded?: { itemId: string; quantity: string; unitCost: string; amount: string };
}

/** The stored amount of an item line loaded for edit, while its item / qty / cost are untouched. */
function loadedItemAmount(line: LineRow): string | null {
  const l = line.loaded;
  if (!l || line.mode !== 'item') return null;
  return line.itemId === l.itemId && line.quantity === l.quantity && line.unitCost === l.unitCost ? l.amount : null;
}

// ---------------------------------------------------------------------------
// Status badge helper
// ---------------------------------------------------------------------------

function statusTone(status: Bill['status']): 'success' | 'warning' | 'danger' | 'neutral' | 'info' {
  switch (status) {
    case 'paid':
      return 'success';
    case 'partial':
      return 'warning';
    case 'void':
      return 'danger';
    default:
      return 'info';
  }
}

function statusLabel(status: Bill['status']): string {
  switch (status) {
    case 'open':
      return 'Open';
    case 'partial':
      return 'Partial';
    case 'paid':
      return 'Paid';
    case 'void':
      return 'Void';
  }
}

// ---------------------------------------------------------------------------
// Empty line factory
// ---------------------------------------------------------------------------

/** Nothing entered on the line (Enter on the last line adds one): it is not validated or saved. */
function isBlankLine(l: LineRow): boolean {
  return (
    !l.accountId &&
    !l.itemId &&
    !l.amount.trim() &&
    !l.quantity.trim() &&
    !String(l.unitCost ?? '').trim() &&
    !l.description.trim() &&
    !l.classId &&
    !l.customerId &&
    !l.jobId
  );
}

function emptyLine(mode: LineMode = 'expense'): LineRow {
  return {
    mode,
    accountId: '',
    amount: '',
    itemId: '',
    quantity: '',
    unitCost: '',
    description: '',
    classId: '',
    customerId: '',
    jobId: '',
  };
}

/**
 * Display amount for a line: explicit amount (expense) or qty x cost (item), rounded to cents the
 * way lib/services/bills.ts saves it (lib/purchaseLineMath.ts): 3 × 1.335 is $4.01, not $4.00.
 */
function lineAmountDec(line: LineRow): Decimal {
  if (line.mode === 'item') {
    const kept = loadedItemAmount(line);
    if (kept != null) return typedLineAmount(kept);
    return billItemLineAmount(line.quantity, line.unitCost);
  }
  return typedLineAmount(line.amount);
}

function lineAmount(line: LineRow): number {
  return lineAmountDec(line).toNumber();
}

// ---------------------------------------------------------------------------
// Page component
// ---------------------------------------------------------------------------

export default function BillsPage() {
  // useFocusId reads the URL (useSearchParams), which needs a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <BillsPageContent />
    </Suspense>
  );
}

function BillsPageContent() {
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const returnAfterSaveRef = useRef(false);
  const [bills, setBills] = useState<Bill[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const vendorChoices = useMemo(() => vendors.map((v) => ({ id: v.id, label: v.displayName })), [vendors]);
  const prefs = usePreferences();
  // Smart defaults: recall the vendor's last bill, default date (lib/useSmartDefaults.ts).
  const smart = useSmartDefaults('bill');
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [classes, setClasses] = useState<ClassRow[]>([]);
  /** Customers for billable lines (empty when the user cannot read customers). */
  const [customers, setCustomers] = useState<CustomerRow[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);

  // Modal state — editingId set means the modal is editing an existing bill.
  const [modalOpen, setModalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // Fix errors where they happen: server fix suggestions + inline field messages.
  const fixer = useErrorFixes<BillBody>();
  const [showErrors, setShowErrors] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  /** Status/paid metadata of the currently open bill so paid/partial/void bills open cleanly read-only. */
  const [editingMeta, setEditingMeta] = useState<Pick<Bill, 'status' | 'amountPaid' | 'amountCredited'> | null>(null);
  const isReadOnly = Boolean(editingId && editingMeta && !isEditable(editingMeta as Bill));
  /** Bumped each time a bill (or a blank form) is loaded: the toolbar re-reads the form then. */
  const [loadCount, setLoadCount] = useState(0);
  const [loadingEditId, setLoadingEditId] = useState<string | null>(null);

  // Form fields
  const [vendorId, setVendorId] = useState('');
  const [billNumber, setBillNumber] = useState('');
  const [date, setDate] = useState(() => todayISO());
  const [dueDate, setDueDate] = useState('');
  const [terms, setTerms] = useState('');
  // Terms list entries (custom and date-driven terms included); the built-in set until it loads.
  const termsChoices = useTermsChoices(TERMS_CHOICES);
  const [memo, setMemo] = useState('');
  const [classId, setClassId] = useState('');
  const [exchangeRate, setExchangeRate] = useState('');
  const [lines, setLines] = useState<LineRow[]>([emptyLine()]);
  /** The vendor the form currently shows (guards late recall responses). */
  const vendorRef = useRef('');
  // D5: the due date follows the bill date and terms until the user types one (QB Enter Bills).
  const dueTyped = useRef(false);
  /** Shown under the vendor picker after accounts were pre-filled (QB vendor pre-fill). */
  const [prefillNote, setPrefillNote] = useState('');
  /** A bill file dropped on a NEW bill: read to fill the form, attached to the bill once saved. */
  const [docFile, setDocFile] = useState<File | null>(null);
  const [docFileUrl, setDocFileUrl] = useState<string | null>(null);
  const [billAttachments, setBillAttachments] = useState<AttachmentInfo[]>([]);
  const [splitDocOpen, setSplitDocOpen] = useState(false);
  const [splitAttachmentId, setSplitAttachmentId] = useState('');
  const [uploadingSplitDoc, setUploadingSplitDoc] = useState(false);
  const splitFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!docFile) {
      setDocFileUrl(null);
      return;
    }
    const url = URL.createObjectURL(docFile);
    setDocFileUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [docFile]);

  const refreshBillAttachments = useCallback(async (id: string) => {
    try {
      const list = await api.get<AttachmentInfo[]>(
        `/api/attachments?entityType=bill&entityId=${encodeURIComponent(id)}`,
      );
      const viewable = (Array.isArray(list) ? list : []).filter(
        (a) => detectDocumentKind(a.mimeType, a.filename) !== 'unsupported',
      );
      setBillAttachments(viewable);
      setSplitAttachmentId((prev) =>
        prev && viewable.some((a) => a.id === prev) ? prev : (viewable[0]?.id ?? ''),
      );
    } catch {
      setBillAttachments([]);
    }
  }, []);

  useEffect(() => {
    if (!modalOpen || !editingId) {
      setBillAttachments([]);
      setSplitAttachmentId('');
      return;
    }
    void refreshBillAttachments(editingId);
  }, [modalOpen, editingId, refreshBillAttachments]);

  async function handleSplitFilePick(file: File | null | undefined) {
    if (!file) return;
    if (detectDocumentKind(file.type, file.name) === 'unsupported') {
      toast('Choose a PDF or image (JPG, PNG, WebP) to preview side-by-side.', 'danger');
      return;
    }
    if (!editingId) {
      setDocFile(file);
      setSplitDocOpen(true);
      return;
    }
    setUploadingSplitDoc(true);
    try {
      const saved = await uploadFiles([file], { entityType: 'bill', entityId: editingId });
      if (saved[0]) {
        toast(`Attached ${saved[0].filename}`, 'success');
        await refreshBillAttachments(editingId);
        setSplitAttachmentId(saved[0].id);
        setSplitDocOpen(true);
      }
    } finally {
      setUploadingSplitDoc(false);
    }
  }

  const activeBillAttachment = billAttachments.find((a) => a.id === splitAttachmentId) ?? billAttachments[0] ?? null;
  const hasNewBillPreview = Boolean(
    !editingId && docFile && docFileUrl && detectDocumentKind(docFile.type, docFile.name) !== 'unsupported',
  );
  const splitBillSrc = hasNewBillPreview
    ? docFileUrl
    : activeBillAttachment
      ? `/api/attachments/${activeBillAttachment.id}?inline=1`
      : null;
  const splitBillDownload = hasNewBillPreview
    ? docFileUrl
    : activeBillAttachment
      ? `/api/attachments/${activeBillAttachment.id}`
      : null;
  const splitBillFilename = hasNewBillPreview
    ? (docFile?.name ?? 'Vendor Bill')
    : (activeBillAttachment?.filename ?? 'Vendor Bill');
  const splitBillMime = hasNewBillPreview
    ? (docFile?.type ?? null)
    : (activeBillAttachment?.mimeType ?? null);
  const canShowSideBySide = Boolean(hasNewBillPreview || billAttachments.length > 0 || editingId);

  // Advanced Inventory (sites / bins / serial & lot) for item lines.
  const adv = useAdvancedInventory(modalOpen);

  // Void confirm
  const [pendingVoid, setPendingVoid] = useState<Bill | null>(null);
  const [voidingId, setVoidingId] = useState<string | null>(null);
  // A line already billed to a customer: the Void question says the invoice stays as it is.
  const billedWarning = useBilledLinesWarning('bill', pendingVoid ? `/api/bills/${pendingVoid.id}` : null);

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------

  const fetchBills = useCallback(async () => {
    try {
      const data = await api.get<Bill[]>('/api/bills');
      setBills(data);
    } catch (err) {
      toastError(err, 'Failed to load bills');
    }
  }, []);

  useEffect(() => {
    async function init() {
      setLoading(true);
      try {
        const [billData, vendorData, accountData, itemData, classData] = await Promise.all([
          api.get<Bill[]>('/api/bills'),
          api.get<Vendor[]>('/api/vendors'),
          api.get<Account[]>('/api/accounts'),
          api.get<{ items: Item[] }>('/api/items'),
          api.get<ClassRow[]>('/api/classes').catch(() => [] as ClassRow[]),
        ]);
        setBills(billData);
        setClasses(classData);
        setVendors(vendorData);
        setAccounts(accountData);
        setItems(itemData.items ?? []);
        api
          .get<CustomerRow[]>('/api/customers')
          .then(setCustomers)
          .catch(() => setCustomers([]));
      } catch (err) {
        toastError(err, 'Failed to load data');
      } finally {
        setLoading(false);
      }
    }
    init();
  }, []);

  // cmdbar: "bill from Staples 120 office supplies" opens a NEW bill filled in (once the
  // vendor/account lists have loaded); the user reviews and saves it as usual.
  usePrefill(
    'bill',
    (p) => {
      openModal();
      const vendor = vendors.find((v) => v.id === p.vendorId);
      // A date typed in the command, else the smart default date (as openModal just set it).
      const billDate = p.date ?? smart.defaultDate();
      if (p.vendorId) setVendorId(p.vendorId);
      setDate(billDate);
      if (p.memo) setMemo(p.memo);
      if (vendor) {
        setTerms(vendor.terms ?? '');
        void fetchDueDateForTerms(billDate, vendor.terms || prefs.company.defaultVendorTerms).then((due) => {
          if (due) setDueDate(due);
        });
      }
      if (p.lines.length) {
        setLines(
          p.lines.map((l) =>
            l.itemId
              ? { ...emptyLine('item'), itemId: l.itemId, quantity: l.quantity ?? '1', unitCost: l.rate ?? '', description: l.description ?? '' }
              : { ...emptyLine('expense'), accountId: l.accountId ?? '', amount: l.amount ?? '', description: l.description ?? '' },
          ),
        );
      }
      setPrefillNote(p.note ?? '');
    },
    !loading,
  );

  // ---------------------------------------------------------------------------
  // ID -> Name lookup helpers
  // ---------------------------------------------------------------------------

  function vendorName(id: string): string {
    return vendors.find((v) => v.id === id)?.displayName ?? '—';
  }

  // ---------------------------------------------------------------------------
  // Modal helpers
  // ---------------------------------------------------------------------------

  function openModal() {
    dueTyped.current = false;
    fixer.clear();
    setShowErrors(false);
    setEditingId(null);
    setEditingMeta(null);
    setVendorId('');
    vendorRef.current = '';
    setBillNumber('');
    // My Preferences > General "Default date": today, or the last bill date entered this session.
    setDate(smart.defaultDate());
    setDueDate('');
    setTerms('');
    setMemo('');
    setClassId('');
    setExchangeRate('');
    setLines([emptyLine()]);
    setPrefillNote('');
    setDocFile(null);
    setSplitDocOpen(false);
    setModalOpen(true);
    setLoadCount((n) => n + 1);
  }

  /**
   * A dropped bill was read (components/DocumentDropZone.tsx): fill the NEW bill for review —
   * vendor (when it matches one on the list), bill #, dates, terms and lines with the suggested
   * account. Nothing is saved; the person checks it and saves as usual.
   */
  function applyDocument(r: DocumentReading) {
    if (editingId) return;
    const vendor = r.match ? vendors.find((v) => v.id === r.match!.id) : undefined;
    if (vendor) {
      setVendorId(vendor.id);
      vendorRef.current = vendor.id;
    }
    if (r.number) setBillNumber(r.number.slice(0, 60));
    const billDate = r.date ?? date;
    if (r.date) setDate(r.date);
    const readTerms = matchTermsChoice(r.terms, termsChoices);
    const termsValue = readTerms?.value ?? vendor?.terms ?? terms;
    if (readTerms || vendor) setTerms(termsValue ?? '');
    if (r.dueDate) {
      setDueDate(r.dueDate);
      dueTyped.current = true;
    } else {
      dueTyped.current = false;
      const ref = termsValue || prefs.company.defaultVendorTerms;
      void fetchDueDateForTerms(billDate, ref).then((due) => {
        if (due && !dueTyped.current) setDueDate(due);
      });
    }
    if (r.lines.length) {
      setLines(
        r.lines.map((l) => ({ ...emptyLine('expense'), accountId: l.accountId ?? '', amount: l.amount, description: l.description })),
      );
    }
    const who = vendor ? '' : r.partyName ? ` Vendor read: "${r.partyName}" (pick it or add it).` : ' Pick the vendor.';
    const acct =
      r.accountSource === 'ai'
        ? ' Account suggested by your AI.'
        : r.accountSource !== 'none'
          ? ` Account ${PREFILL_SOURCE_LABEL[r.accountSource]}.`
          : r.lines.length
            ? ' Choose the account for each line.'
            : '';
    setPrefillNote(`Filled in from ${r.filename}.${who}${acct}`);
  }

  /**
   * Vendor picked on a NEW bill whose lines are still blank: pre-fill the expense accounts
   * (vendor default → last bill/check → learned categorizer). Never overwrites typed lines.
   */
  /** Bill date changed: a due date worked out from the terms moves with it (a typed one stays). */
  function handleDateChange(value: string) {
    setDate(value);
    if (dueTyped.current || !value) return;
    const vendor = vendors.find((v) => v.id === vendorId);
    const ref = terms || vendor?.terms || prefs.company.defaultVendorTerms;
    void fetchDueDateForTerms(value, ref).then((due) => {
      if (due && !dueTyped.current) setDueDate(due);
    });
  }

  /** Terms picked: the due date follows them (Terms list, Standard or Date-Driven). */
  function handleTermsChange(value: string) {
    setTerms(value);
    dueTyped.current = false;
    const vendor = vendors.find((v) => v.id === vendorId);
    const ref = value || vendor?.terms || prefs.company.defaultVendorTerms;
    void fetchDueDateForTerms(date, ref).then((due) => {
      if (due) setDueDate(due);
    });
  }

  async function handleVendorChange(id: string) {
    setVendorId(id);
    vendorRef.current = id;
    setPrefillNote('');
    if (!id || editingId) return;
    const vendor = vendors.find((v) => v.id === id);
    setTerms(vendor?.terms ?? '');
    // Due date from the vendor's terms on the Terms list (else Preferences > Bills default terms).
    void fetchDueDateForTerms(date, vendor?.terms || prefs.company.defaultVendorTerms).then((due) => {
      if (due && vendorRef.current === id) setDueDate(due);
    });
    const blank = (ls: LineRow[]) =>
      ls.every((l) => l.mode === 'expense' && !l.accountId && !l.amount && !l.description);
    // My Preferences > General 'Recall the last transaction for a name' (QB auto-fill): the
    // vendor's last bill gives the terms, class, memo and lines (null when the preference is off).
    const recalled = await smart.recall(id);
    if (vendorRef.current !== id) return; // another vendor was picked meanwhile
    if (recalled) {
      const h = recalled.header;
      if (h.terms) {
        const t = h.terms;
        setTerms(t);
        void fetchDueDateForTerms(date, t).then((due) => {
          if (due && vendorRef.current === id) setDueDate(due);
        });
      }
      if (h.classId) setClassId((prev) => prev || h.classId || '');
      if (h.memo) setMemo((prev) => prev || h.memo || '');
    }
    if (!blank(lines)) return;
    // The vendor's own pre-fill accounts (up to 3) win over recalled / learned lines.
    const own = vendorPrefillAccountIds(vendor);
    if (own.length > 0) {
      setLines(own.map((accountId) => ({ ...emptyLine('expense'), accountId })));
      setPrefillNote("Accounts pre-filled from the vendor's pre-fill accounts.");
      return;
    }
    if (recalled && recalled.lines.length > 0) {
      // Each line keeps its own class (when it differs from the bill's) and billable customer:job.
      setLines((prev) => (blank(prev) ? recalled.lines.map((l) => billRowFromRecall(l, recalled.header.classId)) : prev));
      setPrefillNote(recallNote(recalled));
      return;
    }
    if (recalled) setPrefillNote(recallNote(recalled));
    if (!prefs.my.autoRecallLastTransaction) return;
    // Nothing usable on file for this vendor: the learned categorizer's suggestion (local model).
    const pf = await fetchVendorPrefill({ vendorId: id });
    if (!pf || vendorRef.current !== id) return;
    setLines((prev) => {
      if (!blank(prev)) return prev; // user started typing while we fetched
      return pf.lines.map((l) => ({ ...emptyLine('expense'), accountId: l.accountId }));
    });
    setPrefillNote(`Accounts pre-filled ${PREFILL_SOURCE_LABEL[pf.source]}.`);
  }

  // Drill-downs (Home, the Inventory Center, the transaction log) link here with ?focus=<id>.
  useFocusId(true, (id) => void openEditModal({ id } as Bill));
  // Vendors > Enter Bills (and Home's Enter Bills) open a blank bill, as in QuickBooks.
  useNewParam(() => openModal());

  /** Prefill the form from a saved bill and open the modal in edit mode. */
  // QuickZoom from a report line (/reports/open → ?open=<id>): open that bill.
  useOpenParam((id) => void openEditModal({ id } as Bill), !loading);

  // Only the last bill asked for fills the form: a slow answer for one opened before it is
  // dropped (lib/latestRequest.ts), or the form would hold one bill's lines under another's id.
  const openGate = useRef(createLatestGate());

  async function openEditModal(bill: Bill) {
    const isLatest = openGate.current.begin();
    setLoadingEditId(bill.id);
    try {
      const detail = await api.get<Bill & { lines: BillDetailLine[] }>(`/api/bills/${bill.id}`);
      if (!isLatest()) return;
      setEditingId(bill.id);
      setDocFile(null);
      setEditingMeta({
        status: detail.status,
        amountPaid: detail.amountPaid ?? '0',
        amountCredited: detail.amountCredited ?? '0',
      });
      setVendorId(detail.vendorId);
      vendorRef.current = detail.vendorId;
      setBillNumber(detail.billNumber ?? '');
      setDate(detail.date.slice(0, 10));
      setDueDate(detail.dueDate ? detail.dueDate.slice(0, 10) : '');
      dueTyped.current = Boolean(detail.dueDate);
      setTerms(detail.terms ?? '');
      setMemo(detail.memo ?? '');
      setClassId(detail.classId ?? '');
      setExchangeRate(detail.currency && detail.exchangeRate ? String(Number(detail.exchangeRate)) : '');
      setLines(
        detail.lines.length === 0
          ? [emptyLine()]
          : detail.lines.map((l) => {
              const dims = {
                classId: lineClassOverride(l.classId, detail.classId),
                customerId: l.customerId ?? '',
                jobId: l.customerId ? (l.jobId ?? '') : '',
              };
              if (l.itemId) {
                const qty = Number(l.quantity) || 1;
                const unitCost = Number(l.amount) / qty;
                const shown = { quantity: String(qty), unitCost: String(parseFloat(unitCost.toFixed(4))) };
                return {
                  mode: 'item' as LineMode,
                  accountId: '',
                  amount: '',
                  itemId: l.itemId,
                  ...shown,
                  description: l.description ?? '',
                  ...dims,
                  inv: invFromLine(l),
                  loaded: { itemId: l.itemId, ...shown, amount: l.amount },
                };
              }
              return {
                mode: 'expense' as LineMode,
                accountId: l.accountId,
                amount: l.amount,
                itemId: '',
                quantity: '',
                unitCost: '',
                description: l.description ?? '',
                ...dims,
              };
            }),
      );
      setModalOpen(true);
      setLoadCount((n) => n + 1);
    } catch (err) {
      if (isLatest()) toastError(err, 'Failed to load bill.');
    } finally {
      if (isLatest()) setLoadingEditId(null);
    }
  }

  function closeModal() {
    if (!submitting) {
      setModalOpen(false);
      setSplitDocOpen(false);
      setDocFile(null);
    }
  }

  // QB Previous / Next: bills in date order (Previous from a new bill opens the latest).
  const navOrder = useMemo(
    () => [...bills].sort((a, b) => a.date.localeCompare(b.date) || compareDocNumbers(a.billNumber, b.billNumber)),
    [bills],
  );
  const navIndex = editingId ? navOrder.findIndex((b) => b.id === editingId) : -1;
  const navPrev = editingId ? (navIndex > 0 ? navOrder[navIndex - 1] : null) : navOrder[navOrder.length - 1] ?? null;
  const navNext = editingId && navIndex >= 0 && navIndex < navOrder.length - 1 ? navOrder[navIndex + 1] : null;
  const editingBill = editingId ? bills.find((b) => b.id === editingId) ?? null : null;

  // Line row mutations
  function updateLine(index: number, patch: Partial<LineRow>) {
    setLines((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  /** Item picked on an item-mode line: default the cost from the item's purchase cost. */
  function pickItem(index: number, itemId: string) {
    const item = items.find((it) => it.id === itemId);
    setLines((prev) =>
      prev.map((row, i) =>
        i === index
          ? {
              ...row,
              itemId,
              unitCost: row.unitCost || (item?.purchaseCost ?? ''),
              quantity: row.quantity || '1',
            }
          : row,
      ),
    );
  }

  function addLine(mode: LineMode = 'expense') {
    setLines((prev) => [...prev, emptyLine(mode)]);
  }

  /** Scan-to-add: a scanned item becomes an item line (fills an empty line when there is one). */
  function addScannedItem(it: { id: string; purchaseCost?: string | null }) {
    setLines((prev) => {
      const row: LineRow = { ...emptyLine('item'), itemId: it.id, quantity: '1', unitCost: it.purchaseCost ?? '' };
      const emptyIdx = prev.findIndex((l) => !l.itemId && !l.accountId && !l.amount && !l.quantity);
      if (emptyIdx >= 0) return prev.map((l, i) => (i === emptyIdx ? row : l));
      return [...prev, row];
    });
  }

  function removeLine(index: number) {
    // Keep at least one line (mirrors the per-row remove button being disabled).
    setLines((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== index) : prev));
  }

  // Line-grid keyboard ergonomics: Ctrl+Insert adds a line (same mode as the
  // last line), Ctrl+Delete removes the focused row, Enter moves down.
  // Find-as-you-type pickers for the line grid (type a name or account number, then Tab).
  const accountChoices: TypeaheadChoice[] = accounts.map((a) => ({ id: a.id, label: `${a.code} – ${a.name}`, terms: [a.code, a.name] }));
  const itemChoices: TypeaheadChoice[] = items.map((it) => ({
    id: it.id,
    label: it.name,
    hint: it.type === 'inventory' ? `${Number(it.quantityOnHand ?? 0)} on hand` : undefined,
  }));

  const grid = useGridKeys({
    addRow: () => setLines((prev) => [...prev, emptyLine(prev[prev.length - 1]?.mode ?? 'expense')]),
    removeRow: removeLine,
    disabled: submitting,
  });

  // Running total for display: the sum of the lines rounded as the bill saves them.
  const runningTotal = sumLineAmounts(lines.map(lineAmountDec)).toNumber();
  const selectedVendor = vendors.find((v) => v.id === vendorId);

  // Real-time non-blocking pre-save entry guardrails (duplicates, vendor coding memory, dates, signs).
  const [inspectEntryId, setInspectEntryId] = useState<string | null>(null);
  const guardrailAccountIds = useMemo(
    () => lines.filter((l) => l.mode === 'expense' && l.accountId).map((l) => l.accountId),
    [lines],
  );
  const guardrails = useEntryGuardrails({
    kind: 'bill',
    date,
    amount: runningTotal.toFixed(2),
    vendorId: vendorId || null,
    payeeName: selectedVendor?.displayName ?? null,
    accountIds: guardrailAccountIds,
    excludeDocId: editingId,
    enabled: modalOpen && !isReadOnly && !loading,
  });
  useEffect(() => {
    guardrails.resetDismissed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modalOpen, editingId]);

  // ---------------------------------------------------------------------------
  // Submit new bill
  // ---------------------------------------------------------------------------

  /**
   * Inline field messages (lib/fieldValidation.ts). A line with no account is reported but does
   * not block the save: the server answers with a "Use <default account>" fix.
   */
  function validateForm(): { errors: FieldErrors; blocking: boolean } {
    const entries: Record<string, string | null> = {
      vendor: requiredMessage(vendorId, 'Choose the vendor who sent this bill.'),
      date: dateMessage(date, 'Bill date'),
      due: dateMessage(dueDate, 'Due date', { required: false, notBefore: date ? { value: date, what: 'the bill date' } : undefined }),
    };
    const someFilled = lines.some((l) => !isBlankLine(l));
    lines.forEach((line, i) => {
      const n = i + 1;
      // A blank line (Enter on the last line adds one) is left out, as in QuickBooks.
      if (someFilled && isBlankLine(line)) return;
      if (line.mode === 'item') {
        entries[`line-${i}-item`] = requiredMessage(line.itemId, `Line ${n}: choose an item.`);
        entries[`line-${i}-qty`] = Number(line.quantity) > 0 ? null : `Line ${n}: the quantity must be more than zero.`;
        // 0 is a cost too (items received at no charge, e.g. a no-charge line of a purchase order).
        entries[`line-${i}-cost`] =
          String(line.unitCost ?? '').trim() !== '' && Number(line.unitCost) >= 0 ? null : `Line ${n}: enter what each one cost (0 for no charge).`;
        return;
      }
      entries[`line-${i}-account`] = requiredMessage(line.accountId, `Line ${n}: choose an account.`);
      entries[`line-${i}-amount`] = amountMessage(line.amount, { label: `Line ${n} amount`, required: true, allowZero: true });
    });
    const errors = collectErrors(entries);
    return { errors, blocking: Object.keys(errors).some((k) => !/^line-\d+-account$/.test(k)) };
  }
  const fieldErrors: FieldErrors = showErrors ? validateForm().errors : {};

  /** Copy a fix's changes (request-body paths) back onto the form. */
  function applyToForm(patched: BillBody, fix: ErrorFix, lineIdx: number[] = []) {
    for (const op of fix.patch ?? []) {
      const value = getPath(patched, op.path);
      if (op.path === 'date' && typeof value === 'string') setDate(value);
      else if (op.path === 'billNumber') setBillNumber(typeof value === 'string' ? value : '');
      else {
        const lp = parseLinePath(op.path);
        if (lp?.collection === 'lines' && (lp.field === 'accountId' || lp.field === 'amount' || lp.field === 'classId')) {
          // Body line → form line (blank form lines are not sent).
          updateLine(lineIdx[lp.index] ?? lp.index, { [lp.field]: typeof value === 'string' ? value : '' });
        }
      }
    }
  }

  /** Save the bill. Throws on failure (the fix presenter shows it). */
  async function send(body: BillBody) {
    setSubmitting(true);
    try {
      const saved = await (editingId
        ? api.patch<{ id?: string }>(`/api/bills/${editingId}`, body)
        : api.post<{ id?: string }>('/api/bills', body));
      // The bill file dropped on the form goes onto the new bill (Doc Center attachment).
      if (!editingId && docFile && saved?.id) {
        await uploadFiles([docFile], { entityType: 'bill', entityId: saved.id });
        setDocFile(null);
      }
      // Smart default date: the date this new bill was saved with (a "move the date" fix included).
      if (!editingId) smart.rememberDate(typeof body.date === 'string' ? body.date : date);
      toast(editingId ? 'Bill updated.' : 'Bill created.', 'success');
      fixer.clear();
      setModalOpen(false);
      await fetchBills();
      if (returnAfterSaveRef.current && returnTarget) {
        returnAfterSaveRef.current = false;
        router.push(returnTarget.href);
      }
    } finally {
      setSubmitting(false);
    }
  }

  /** The body Save sends (blank lines left out), and for each line sent its row on the form. */
  function billBody(): { payload: BillBody; lineIdx: number[] } {
    // Blank lines are not sent; lineIdx maps each sent line back to its form line.
    const kept = lines.map((l, i) => ({ l, i })).filter(({ l }) => !isBlankLine(l));
    const lineIdx = kept.map(({ i }) => i);
    const payload: BillBody = {
      vendorId,
      billNumber: billNumber.trim() || undefined,
      date,
      dueDate: dueDate || undefined,
      terms: terms || undefined,
      memo: memo.trim() || undefined,
      classId: classId || (editingId ? null : undefined),
      exchangeRate: selectedVendor?.currency && exchangeRate.trim() ? exchangeRate.trim() : undefined,
      lines: kept.map(({ l }) => {
        // Blank class = the bill's class (the service fills it in).
        const dims = {
          classId: l.classId || null,
          customerId: l.customerId || null,
          jobId: (l.customerId && l.jobId) || null,
        };
        // An untouched loaded item line re-sends its stored amount (the server derives the
        // exact unit cost from it) — the shown cost is rounded, and qty x rounded cost can
        // differ from the stored amount by a cent or more.
        const keptAmount = loadedItemAmount(l);
        return l.mode === 'item'
          ? {
              itemId: l.itemId,
              quantity: l.quantity,
              ...(keptAmount != null ? { amount: keptAmount } : { unitCost: l.unitCost }),
              description: l.description.trim() || undefined,
              ...dims,
              ...inventoryLinePayload(l.inv),
            }
          : {
              accountId: l.accountId,
              description: l.description.trim() || undefined,
              amount: l.amount,
              ...dims,
            };
      }),
    };
    return { payload, lineIdx };
  }

  async function handleSubmit() {
    setShowErrors(true);
    const check = validateForm();
    if (check.blocking) {
      focusFirstError('bill', check.errors);
      return;
    }

    if (!confirmTransactionDate(date, prefs)) return;
    // Duplicate vendor reference numbers (Preferences > Bills) are caught by the server, which
    // offers a "Keep it anyway" fix.

    {
      const { payload, lineIdx } = billBody();
      const ctx = {
        payload,
        resubmit: send,
        applyToForm: (patched: BillBody, fix: ErrorFix) => applyToForm(patched, fix, lineIdx),
        fallback: editingId ? 'Failed to update bill.' : 'Failed to create bill.',
      };
      // Class tracking "warn when a transaction has no class" (lib/formPrefs.ts): offer fixes
      // instead of a yes/no box — use the class already on another line (or the only class), or
      // save without one. A bill-level class covers every line left blank (the service fills it).
      const classless = classWarningApplies(classId || null, prefs)
        ? missingClassCheck(payload.lines as { classId?: string | null }[], classes)
        : null;
      if (classless) {
        fixer.offer({ title: classless.title, message: classless.message }, missingClassFixes(classless), ctx);
        return;
      }
      try {
        await send(payload);
      } catch (err) {
        fixer.report(err, ctx);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Void bill
  // ---------------------------------------------------------------------------

  async function handleVoid(id: string) {
    setVoidingId(id);
    try {
      await api.del(`/api/bills/${id}`);
      toast('Bill voided.', 'success');
      setPendingVoid(null);
      await fetchBills();
    } catch (err) {
      toastError(err, 'Failed to void bill.');
    } finally {
      setVoidingId(null);
    }
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Bills"
        icon={Receipt}
        action={
          <span className="flex items-center gap-2">
            <Link href="/pay-bills">
              <Button variant="secondary">
                <Banknote className="h-4 w-4" />
                Pay Bills
              </Button>
            </Link>
            <Button onClick={openModal}>
              <Plus className="h-4 w-4" />
              New Bill
            </Button>
          </span>
        }
      />

      <p className="-mt-4 mb-4 text-sm text-navy/60">
        A bill is money you owe a vendor. Until you pay it, it sits in Accounts Payable{' '}
        <Help term="ap" side="bottom" />. Pay it from{' '}
        <Link href="/pay-bills" className="text-electric underline">Pay Bills</Link>.
      </p>

      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="p-12 flex items-center justify-center gap-2 text-navy/40 text-sm">
            <Spinner className="h-4 w-4" /> Loading bills…
          </div>
        ) : bills.length === 0 ? (
          <EmptyState
            icon={Receipt}
            title="No bills yet"
            message="Got a bill you will pay later? Enter it here so you know what you owe (Accounts Payable). When you pay it, use Pay Bills."
            action={
              <Button onClick={openModal}>
                <Plus className="h-4 w-4" /> New Bill
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Bill #</Th>
                <Th>Vendor</Th>
                <Th>Date</Th>
                <Th>Due Date</Th>
                <Th numeric>Total</Th>
                <Th numeric>Balance Due</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {bills.map((bill) => (
                <RowDropAttachTr
                  key={bill.id}
                  entityType="bill"
                  entityId={bill.id}
                  attachLabel={bill.billNumber ? `Bill #${bill.billNumber}` : `Bill (${vendorName(bill.vendorId)})`}
                  data-source-ref={`bill:${bill.id}`}
                  data-row-open=""
                  className="transition-colors hover:bg-electric/[.04] cursor-pointer"
                  onDoubleClick={() => void openEditModal(bill)}
                >
                  <Td className="font-mono text-sm">{bill.billNumber ?? <span className="text-navy/30 italic">—</span>}</Td>
                  <Td className="font-medium">{vendorName(bill.vendorId)}</Td>
                  <Td>{bill.date ? formatDate(bill.date, 'MMM d, yyyy') : '—'}</Td>
                  <Td>{bill.dueDate ? formatDate(bill.dueDate, 'MMM d, yyyy') : <span className="text-navy/30">—</span>}</Td>
                  <Td numeric>
                    {formatCurrency(bill.total)}
                    {bill.currency && <span className="ml-1 text-xs text-navy/50">{bill.currency}</span>}
                  </Td>
                  <Td numeric className="font-semibold">
                    {formatCurrency(bill.balanceDue)}
                  </Td>
                  <Td>
                    <Badge tone={statusTone(bill.status)}>{statusLabel(bill.status)}</Badge>
                  </Td>
                  <Td className="text-right">
                    {isEditable(bill) ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={loadingEditId === bill.id}
                        loading={loadingEditId === bill.id}
                        onClick={() => openEditModal(bill)}
                        title="Edit this bill (re-posts the GL entry)"
                      >
                        <Pencil className="h-4 w-4" />
                        Edit
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={loadingEditId === bill.id}
                        loading={loadingEditId === bill.id}
                        onClick={() => openEditModal(bill)}
                        title="View bill details and attachments (read-only)"
                      >
                        <Eye className="h-4 w-4" />
                        View
                      </Button>
                    )}
                    {bill.status !== 'void' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-red-500 hover:text-red-700 hover:bg-red-50"
                        disabled={voidingId === bill.id}
                        onClick={() => setPendingVoid(bill)}
                      >
                        <Trash2 className="h-4 w-4" />
                        Void
                      </Button>
                    )}
                  </Td>
                </RowDropAttachTr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* New / Edit / View Bill Modal */}
      <Modal
        open={modalOpen}
        onClose={closeModal}
        title={isReadOnly ? 'View Bill' : editingId ? 'Edit Bill' : 'New Bill'}
        size={splitDocOpen ? 'xl' : 'lg'}
        confirmChanges={!isReadOnly}
        footer={
          isReadOnly ? (
            <Button variant="secondary" onClick={closeModal}>
              Close
            </Button>
          ) : (
          <>
            <MemorizeButton
              docType="bill"
              shortcut={modalOpen}
              defaultName={vendors.find((v) => v.id === vendorId)?.displayName}
              getTemplate={() => {
                if (!vendorId) return 'Pick a vendor before memorizing.';
                // The bill as Save would send it (terms, memo, class, each line's class, customer
                // and job), less what belongs to this one bill: lib/purchaseMemorize.ts.
                const template = memorizedBillTemplate(billBody().payload);
                if ((template.lines as unknown[]).length === 0) return 'Add at least one line before memorizing.';
                return template;
              }}
            />
            <Button variant="secondary" onClick={closeModal} disabled={submitting}>
              Cancel
            </Button>
            <SaveAndNewButton disabled={submitting} />
            <Button
              data-shortcut="save-close"
              onClick={() => {
                returnAfterSaveRef.current = false;
                void handleSubmit();
              }}
              loading={submitting}
            >
              Save &amp; Close
            </Button>
            <SaveAndReturnButton
              target={returnTarget}
              onClick={() => {
                returnAfterSaveRef.current = true;
                void handleSubmit();
              }}
              loading={submitting}
            />
          </>
          )
        }
      >
        <div className={splitDocOpen ? 'grid grid-cols-1 lg:grid-cols-12 gap-5 items-start' : undefined}>
        <div className={splitDocOpen ? 'space-y-4 lg:col-span-7 min-w-0' : 'space-y-4'} data-qb-tab-order="">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <TransactionNav
                sourceRef={editingId ? `bill:${editingId}` : null}
                onPrevious={navPrev ? () => void openEditModal(navPrev) : null}
                onNext={navNext ? () => void openEditModal(navNext) : null}
                onRevert={() => (editingId ? void openEditModal({ id: editingId } as Bill) : openModal())}
                loadKey={`${loadCount}:${editingId ?? 'new'}`}
              />
            </div>
            {canShowSideBySide && (
              <Button
                type="button"
                size="sm"
                variant={splitDocOpen ? 'primary' : 'secondary'}
                aria-pressed={splitDocOpen}
                onClick={() => {
                  const next = !splitDocOpen;
                  setSplitDocOpen(next);
                  if (next && editingId) void refreshBillAttachments(editingId);
                }}
                data-nav-ignore=""
              >
                <Columns2 className="h-3.5 w-3.5" aria-hidden="true" />
                View side-by-side
                {billAttachments.length > 0 && ` (${billAttachments.length})`}
              </Button>
            )}
          </div>
          {fixer.panel}
          {isReadOnly && editingMeta ? (
            <div className="rounded-lg bg-amber-50 border border-amber-300 px-3 py-2 text-xs text-amber-950">
              {editingMeta.status === 'void' ? (
                <span>This bill has been voided and is read-only. Press <strong>Ctrl+H</strong> (or click Journal above) for transaction history.</span>
              ) : (
                <span>
                  This bill is read-only because{' '}
                  {Number(editingMeta.amountPaid) > 0 && `${formatCurrency(editingMeta.amountPaid)} has been paid`}
                  {Number(editingMeta.amountPaid) > 0 && Number(editingMeta.amountCredited) > 0 ? ' and ' : ''}
                  {Number(editingMeta.amountCredited) > 0 && `${formatCurrency(editingMeta.amountCredited)} in vendor credits is applied`}
                  . To edit this bill, unapply credits or void the payment in{' '}
                  <Link href="/pay-bills" className="font-semibold underline">Pay Bills</Link>{' '}
                  first (or press <strong>Ctrl+H</strong> to jump straight to the linked payment).
                </span>
              )}
            </div>
          ) : editingId ? (
            <p className="text-xs text-navy/50 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2">
              Saving re-posts the bill&apos;s journal entry on the new date and re-receives any
              inventory item lines. Editing is only possible while no payments or credits are applied.
            </p>
          ) : null}
          {!editingId && (
            <DocumentDropZone kind="bill" file={docFile} onFileChange={setDocFile} onRead={applyDocument} disabled={submitting} />
          )}
          {/* Vendor */}
          <div>
            <Label htmlFor="bill-vendor" required>Vendor <Help term="ap" /></Label>
            <NameField
              id="bill-vendor"
              nameType="vendor"
              autoFocus
              value={vendorId}
              choices={vendorChoices}
              onChange={(id) => void handleVendorChange(id)}
              onAdded={(n) => {
                setVendors((prev) => [...prev, { id: n.id, displayName: n.label }]);
              }}
              placeholder="Type a vendor name…"
              aria-required="true"
              {...fieldA11y('bill', 'vendor', fieldErrors)}
            />
            <FieldError formId="bill" name="vendor" errors={fieldErrors} />
            {prefillNote && <p className="mt-1 text-xs text-electric">{prefillNote}</p>}
          </div>

          {/* Bill Number + Date row */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="bill-number">Bill # (optional)</Label>
              <Input
                id="bill-number"
                placeholder="e.g. INV-1001"
                value={billNumber}
                onChange={(e) => setBillNumber(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="bill-date" required>Bill Date</Label>
              <DateInput
                id="bill-date"
                value={date}
                onChange={(e) => handleDateChange(e.target.value)}
                aria-required="true"
                {...fieldA11y('bill', 'date', fieldErrors)}
              />
              <FieldError formId="bill" name="date" errors={fieldErrors} />
            </div>
          </div>

          {/* Terms + Due Date */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="bill-terms">Terms</Label>
              <Select id="bill-terms" value={terms} onChange={(e) => handleTermsChange(e.target.value)}>
                <option value="">Vendor&apos;s terms</option>
                {withCurrentTerms(termsChoices, terms).map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="bill-due">Due Date (optional)</Label>
              <DateInput
                id="bill-due"
                value={dueDate}
                onChange={(e) => {
                  dueTyped.current = Boolean(e.target.value);
                  setDueDate(e.target.value);
                }}
                {...fieldA11y('bill', 'due', fieldErrors)}
              />
              <FieldError formId="bill" name="due" errors={fieldErrors} />
              <p className="mt-1 text-xs text-navy/40">Leave blank to work it out from the terms.</p>
            </div>
          </div>

          {/* Foreign-currency vendor */}
          {selectedVendor?.currency && (
            <div className="grid grid-cols-2 gap-3 rounded-lg border border-electric/20 bg-electric/5 p-3">
              <p className="text-xs text-navy/70">
                This vendor bills in <strong>{selectedVendor.currency}</strong>. Enter the amounts in{' '}
                {selectedVendor.currency}; the books record them in your home currency at the exchange rate.
              </p>
              <div>
                <Label htmlFor="bill-fx">Exchange rate (home per 1 {selectedVendor.currency})</Label>
                <Input
                  id="bill-fx"
                  inputMode="decimal"
                  placeholder="Use the rate from Currencies"
                  value={exchangeRate}
                  onChange={(e) => setExchangeRate(e.target.value)}
                />
              </div>
            </div>
          )}

          <div className={prefs.company.classTrackingEnabled || classId ? 'grid grid-cols-2 gap-3' : ''}>
            <div>
              <Label htmlFor="bill-memo">Memo</Label>
              <Input id="bill-memo" placeholder="Optional note" value={memo} onChange={(e) => setMemo(e.target.value)} />
            </div>
            {(prefs.company.classTrackingEnabled || classId) && (
              <div>
                <Label htmlFor="bill-class">Class (optional)</Label>
                <Select id="bill-class" value={classId} onChange={(e) => setClassId(e.target.value)}>
                  <option value="">No class</option>
                  {classes.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>

          {/* Line items */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <Label className="mb-0" required>Line Items</Label>
              <span className="flex items-center gap-3">
                <BarcodeScanInput onItem={addScannedItem} />
                <button
                  type="button"
                  onClick={() => addLine('expense')}
                  className="text-xs text-electric font-semibold hover:text-electric/70 flex items-center gap-1"
                >
                  <Plus className="h-3 w-3" /> Expense Line
                </button>
                <button
                  type="button"
                  onClick={() => addLine('item')}
                  className="text-xs text-electric font-semibold hover:text-electric/70 flex items-center gap-1"
                >
                  <Plus className="h-3 w-3" /> Item Line
                </button>
              </span>
            </div>

            <div className="space-y-2" onKeyDown={grid.onKeyDown}>
              {lines.map((line, idx) => (
                <div key={idx} data-grid-row className="space-y-1">
                <div className="flex gap-2 items-start">
                  {/* Mode toggle */}
                  <div className="flex rounded-lg border border-slate-200 overflow-hidden shrink-0">
                    {(['expense', 'item'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => updateLine(idx, { mode: m })}
                        className={`px-2 py-2 text-[10px] font-semibold uppercase transition-colors ${
                          line.mode === m
                            ? 'bg-electric text-white'
                            : 'bg-white text-navy/50 hover:bg-slate-50'
                        }`}
                        title={m === 'expense' ? 'Expense (account) line' : 'Item line'}
                      >
                        {m === 'expense' ? 'Acct' : 'Item'}
                      </button>
                    ))}
                  </div>

                  {line.mode === 'item' ? (
                    <>
                      {/* Item */}
                      <div className="flex-1 min-w-0">
                        <TypeaheadSelect
                          aria-label={`Line ${idx + 1} item`}
                          placeholder="Item…"
                          value={line.itemId}
                          onChange={(id) => pickItem(idx, id)}
                          choices={itemChoices}
                          {...fieldA11y('bill', `line-${idx}-item`, fieldErrors)}
                        />
                      </div>

                      {/* Qty */}
                      <div className="w-16 shrink-0">
                        <AmountInput
                          placeholder="Qty"
                          aria-label={`Line ${idx + 1} quantity`}
                          {...fieldA11y('bill', `line-${idx}-qty`, fieldErrors)}
                          value={line.quantity}
                          onChange={(e) => updateLine(idx, { quantity: e.target.value })}
                        />
                      </div>

                      {/* Unit cost */}
                      <div className="w-24 shrink-0">
                        <AmountInput
                          placeholder="Cost"
                          aria-label={`Line ${idx + 1} cost each`}
                          {...fieldA11y('bill', `line-${idx}-cost`, fieldErrors)}
                          value={line.unitCost}
                          onChange={(e) => updateLine(idx, { unitCost: e.target.value })}
                        />
                      </div>

                      {/* Computed amount */}
                      <div className="w-20 shrink-0 pt-2 text-right text-xs font-semibold text-navy/70 tabular-nums">
                        {formatCurrency(lineAmount(line).toFixed(2))}
                      </div>
                    </>
                  ) : (
                    <>
                      {/* Account */}
                      <div className="flex-1 min-w-0">
                        <AccountSelect
                          aria-label={`Line ${idx + 1} account`}
                          placeholder="Account…"
                          value={line.accountId}
                          onChange={(id) => updateLine(idx, { accountId: id })}
                          choices={accountChoices}
                          accounts={accounts}
                          onAccountCreated={(a) => setAccounts((prev) => [...prev, a as unknown as Account])}
                          {...fieldA11y('bill', `line-${idx}-account`, fieldErrors)}
                        />
                      </div>

                      {/* Description */}
                      <div className="flex-1 min-w-0">
                        <Input
                          placeholder="Description"
                          value={line.description}
                          onChange={(e) => updateLine(idx, { description: e.target.value })}
                        />
                      </div>

                      {/* Amount */}
                      <div className="w-24 shrink-0">
                        <AmountInput
                          placeholder="0.00"
                          aria-label={`Line ${idx + 1} amount`}
                          {...fieldA11y('bill', `line-${idx}-amount`, fieldErrors)}
                          value={line.amount}
                          onChange={(e) => updateLine(idx, { amount: e.target.value })}
                        />
                      </div>
                    </>
                  )}

                  {/* Remove */}
                  <button
                    type="button"
                    onClick={() => removeLine(idx)}
                    disabled={lines.length === 1}
                    className="mt-1 text-red-400 hover:text-red-600 disabled:opacity-20 disabled:pointer-events-none"
                    title="Remove line"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
                {(prefs.company.classTrackingEnabled || line.classId || customers.length > 0 || line.customerId) && (
                  <div className="flex gap-2 pl-[4.5rem] pr-6">
                    {(prefs.company.classTrackingEnabled || line.classId) && (
                      <div className="flex-1 min-w-0">
                        <Select
                          aria-label={`Line ${idx + 1} class`}
                          value={line.classId}
                          onChange={(e) => updateLine(idx, { classId: e.target.value })}
                        >
                          <option value="">{classId ? 'Bill class' : 'No class'}</option>
                          {classes.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}
                    {(customers.length > 0 || line.customerId) && (
                      <div className="flex-1 min-w-0">
                        <Select
                          aria-label={`Line ${idx + 1} billable customer`}
                          value={line.customerId}
                          onChange={(e) => updateLine(idx, { customerId: e.target.value, jobId: '' })}
                        >
                          <option value="">Not billable</option>
                          {line.customerId && !customers.some((c) => c.id === line.customerId) && (
                            <option value={line.customerId}>(customer)</option>
                          )}
                          {customers.map((c) => (
                            <option key={c.id} value={c.id}>
                              Billable to {c.displayName}
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}
                  </div>
                )}
                {line.mode === 'item' && (
                  <InventoryLineFields
                    adv={adv}
                    item={items.find((it) => it.id === line.itemId)}
                    quantity={line.quantity}
                    direction="in"
                    value={line.inv}
                    onChange={(inv) => updateLine(idx, { inv })}
                  />
                )}
                </div>
              ))}
            </div>
            {/* Line messages (each input points at its own message via aria-describedby). */}
            {Object.keys(fieldErrors)
              .filter((k) => k.startsWith('line-'))
              .map((k) => (
                <FieldError key={k} formId="bill" name={k} errors={fieldErrors} />
              ))}

            {/* Running total */}
            <div className="mt-3 flex justify-end">
              <span className="text-sm text-navy/50 mr-2">Total:</span>
              <span className="text-sm font-bold text-navy tabular-nums">
                {formatCurrency(runningTotal.toFixed(2))}
              </span>
            </div>
          </div>
          {!isReadOnly && (
            <EntryGuardrailsBanner
              warnings={guardrails.warnings}
              onDismiss={guardrails.dismiss}
              onInspectEntry={(id) => setInspectEntryId(id)}
              onSwitchAccount={(accountId, accountLabel) => {
                const idx = lines.findIndex((row) => row.mode === 'expense' && row.accountId && row.accountId !== accountId);
                if (idx < 0) return;
                setLines((prev) => prev.map((row, i) => (i === idx ? { ...row, accountId } : row)));
                toast(`Switched account to ${accountLabel}.`, 'info');
              }}
            />
          )}
          <AttachmentPanel entityType="bill" entityId={editingId} />
        </div>

        {splitDocOpen && (
          <div className="lg:col-span-5 lg:sticky lg:top-0" data-nav-ignore="">
            <input
              ref={splitFileInputRef}
              type="file"
              accept="application/pdf,image/jpeg,image/png,image/webp"
              className="sr-only"
              aria-label="Upload vendor bill PDF or image"
              onChange={(e) => {
                void handleSplitFilePick(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <SplitDocumentViewer
              src={splitBillSrc}
              downloadUrl={splitBillDownload}
              filename={splitBillFilename}
              mimeType={splitBillMime}
              onHide={() => setSplitDocOpen(false)}
              viewportClassName="h-[60vh]"
              toolbarExtra={
                <div className="flex flex-wrap items-center gap-1">
                  {billAttachments.length > 1 && (
                    <Select
                      aria-label="Select bill attachment"
                      className="h-7 w-32 py-0.5 text-xs"
                      value={activeBillAttachment?.id ?? ''}
                      onChange={(e) => setSplitAttachmentId(e.target.value)}
                    >
                      {billAttachments.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.filename}
                        </option>
                      ))}
                    </Select>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="px-2 py-1 text-xs"
                    loading={uploadingSplitDoc}
                    onClick={() => splitFileInputRef.current?.click()}
                  >
                    <Upload className="h-3 w-3" aria-hidden="true" /> Upload
                  </Button>
                </div>
              }
              emptyState={
                <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                  <Receipt className="h-9 w-9 text-navy/25" aria-hidden="true" />
                  <div>
                    <p className="text-sm font-semibold text-navy">No PDF or image attached yet</p>
                    <p className="mt-1 text-xs text-navy/55">
                      Upload the vendor&apos;s bill PDF or photo to compare it side-by-side with your line items.
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    loading={uploadingSplitDoc}
                    onClick={() => splitFileInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" /> Attach bill PDF / image
                  </Button>
                </div>
              }
            />
          </div>
        )}
        </div>
      </Modal>

      <EntryDetailModal entryId={inspectEntryId} back="/bills" onClose={() => setInspectEntryId(null)} />

      {/* Void confirm */}
      <ConfirmDialog
        open={!!pendingVoid}
        title="Void bill?"
        message={
          <>
            {`Void bill ${pendingVoid?.billNumber ? `#${pendingVoid.billNumber}` : `for ${pendingVoid ? vendorName(pendingVoid.vendorId) : ''}`} (${formatCurrency(pendingVoid?.total ?? '0')})? This reverses the posted entry and cannot be undone.`}
            {billedWarning && <span className="block mt-3 font-medium text-red-700">{billedWarning}</span>}
          </>
        }
        confirmLabel="Void"
        tone="danger"
        loading={!!voidingId}
        onConfirm={() => pendingVoid && handleVoid(pendingVoid.id)}
        onClose={() => setPendingVoid(null)}
      />
    </main>
  );
}
