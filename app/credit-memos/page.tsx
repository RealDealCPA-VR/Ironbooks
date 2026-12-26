'use client';

import { Suspense, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { NameField } from '@/components/NameField';
import { ItemQuickAddModal, NEW_ITEM_OPTION, NewItemLink, NoItemsPrompt, type QuickAddedItem } from '@/components/ItemQuickAddModal';
import { RotateCcw, Plus, PlusCircle, MinusCircle, Pencil } from 'lucide-react';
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
  Table,
  Th,
  Td,
  Tr,
  Modal,
  PageHeader,
  Spinner,
  toast,
  useGridKeys,
} from '@/components/ui';
import { api } from '@/lib/client';
import { bundlePartDescription, bundlePartQuantity, expandBundleRow, isBundle } from '@/lib/bundleLines';
import { useFocusId, useNewParam } from '@/lib/useFocusParam';
import { useOpenParam } from '@/lib/useOpenParam';
import { todayISO } from '@/lib/dates';
// wave2 prefs: Memorize (Ctrl+M)
import MemorizeButton from '@/components/MemorizeButton';
import { formatCurrency } from '@/lib/money';
import {
  BarcodeScanInput,
  InventoryLineFields,
  type InvDetail,
  invFromLine,
  inventoryLinePayload,
  useAdvancedInventory,
} from '@/components/inventory/AdvancedInventory';
import { formatDate } from '@/lib/format';
import {
  EMPTY_SHIPPING,
  FormSendButtons,
  ShippingSection,
  type ShippingState,
  shippingFromDoc,
  shippingPayload,
  useCustomerSalesDefaults,
} from '@/components/sales/SalesExtras';
import {
  DocNumberField,
  docNo,
  useDocNumber,
  useDuplicateNumberConfirm,
} from '@/components/sales/DocNumberField';
import { usePreferences } from '@/lib/usePreferences';
import { confirmClassAssigned } from '@/lib/formPrefs';
import { usePriceQuotes, samePrice } from '@/lib/usePriceQuotes';
import { PriceSourceBadge } from '@/components/PriceSourceBadge';
import { previewSalesTotals } from '@/lib/salesLineMath';
import { TransactionNav, useAdjacentTransactions } from '@/components/TransactionNav';
import AttachmentPanel from '@/components/AttachmentPanel'; // J9 Doc Center
// salesar (B8 / B9): Customer Message picker and the per-line Sales Tax Code column.
import {
  CustomerMessageField,
  LineTaxCodeCell,
  customerTaxStatus,
  useCustomerMessages,
  useSalesTaxCodes,
} from '@/components/sales/FormLists';
import {
  activeTaxItemId,
  customerMessagePayload,
  itemLineTaxCode,
  lineTaxPayload,
  taxItemChoices,
  taxItemLabel,
  withShownTaxable,
} from '@/lib/salesFormListsClient';
import { SaveAndNewButton } from '@/components/FormShortcuts';
import { useReturnTarget } from '@/lib/useReturnTarget';
import SaveAndReturnButton from '@/components/SaveAndReturnButton';
import { isCustomerRefundSourceAccount } from '@/lib/accountTypes';
import EntryDetailModal from '@/components/EntryDetailModal';
import { EntryGuardrailsBanner } from '@/components/EntryGuardrailsBanner';
import { useEntryGuardrails } from '@/lib/useEntryGuardrails';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Customer {
  id: string;
  displayName: string;
}

interface Invoice {
  id: string;
  invoiceNumber: number;
  refNumber?: string | null;
  customerId: string;
  status: string;
  balanceDue: string;
  total: string;
}

interface CreditMemo {
  id: string;
  memoNumber: number;
  /** Credit No. the user typed / sees. */
  refNumber?: string | null;
  customerId: string;
  date: string;
  status: 'open' | 'paid' | 'void';
  total: string;
  unapplied: string;
  refundedAmount: string;
  memo: string | null;
}

/** GET /api/credit-memos/:id — prefills the edit form (wave2 sales C1). */
interface CreditMemoDetail extends CreditMemo {
  taxRateId: string | null;
  /** The memo's Class and Customer:Job (lines without their own take them). */
  classId?: string | null;
  jobId?: string | null;
  /** The rate the memo was charged at (an edit keeping the same tax item keeps it). */
  taxRateValue?: string | null;
  toBePrinted?: boolean;
  toBeEmailed?: boolean;
  /** Customer Message list entry printed at the foot of the memo. */
  customerMessageId?: string | null;
  /** The customer's P.O. number (printed as P.O. Number). */
  poNumber?: string | null;
  lines: Array<{
    itemId: string | null;
    accountId?: string | null;
    description: string | null;
    quantity: string;
    rate: string;
    taxable?: boolean;
    /** The line's Sales Tax Code (null on lines saved before codes: shown by `taxable`). */
    salesTaxCodeId?: string | null;
    classId?: string | null;
    jobId?: string | null;
    restock?: boolean;
    // Advanced Inventory detail (present only when stored for the line)
    siteId?: string | null;
    binId?: string | null;
    serialNumbers?: string[] | null;
    lotNumber?: string | null;
    lotExpiration?: string | null;
  }>;
  applications: Array<{ id: string; invoiceId: string; invoiceNumber: number; invoiceRef?: string | null; amount: string; paymentId: string | null }>;
}

interface ClassRow {
  id: string;
  name: string;
  isActive?: boolean | null;
}

interface Job {
  id: string;
  name: string;
  customerId: string | null;
}

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string | null;
}

interface Item {
  id: string;
  name: string;
  /** service | inventory | non_inventory | bundle | other_charge | discount | subtotal | sales_tax | … */
  type: string;
  salesPrice: string | null;
  incomeAccountId?: string | null;
  taxable: boolean;
  /** salesar (B9): the item's Sales Tax Code (a picked item defaults the line to it). */
  salesTaxCodeId?: string | null;
  trackingMode?: string | null;
}

interface TaxRate {
  id: string;
  name: string;
  rate: string; // fraction, e.g. "0.082500"
  /** false = made inactive (offered only on a memo that already has it). */
  isActive?: boolean | null;
}

interface LineRow {
  itemId: string;
  /** The line's own income/offset account (e.g. Bad Debt write-off): kept through an edit and cleared when itemId changes (B1-1). */
  accountId?: string | null;
  description: string;
  quantity: string;
  rate: string;
  taxable: boolean;
  /** salesar (B9): the line's Sales Tax Code ('' / absent = the standard code for `taxable`). */
  salesTaxCodeId?: string;
  /** Inventory items only: true = return to stock, false = damaged write-off. */
  restock: boolean;
  /** The line's own class / job (API, batch, Accountant's Copy): kept through an edit. */
  classId?: string | null;
  jobId?: string | null;
  /** Advanced pricing (B12): the user typed the rate, so automatic prices leave it alone. */
  rateManual?: boolean;
  /** Set while this row's bundle is loading its parts (lib/bundleLines.ts). */
  expandingBundle?: string;
  /** Advanced Inventory: site / bin / serials / lot the returned goods go back to. */
  inv?: InvDetail;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statusTone(status: CreditMemo['status']): 'info' | 'success' | 'neutral' | 'warning' {
  if (status === 'open') return 'info';
  if (status === 'paid') return 'success';
  return 'neutral';
}

function statusLabel(status: CreditMemo['status']): string {
  if (status === 'open') return 'Open';
  if (status === 'paid') return 'Applied';
  return 'Void';
}

/**
 * Mirror the service math (item-type aware): discount items subtract, subtotal items add
 * nothing, sales-tax items add to the tax; the rate's tax applies to taxable lines only.
 */
function computeLiveTotals(lines: LineRow[], items: Item[], taxRate: number) {
  return previewSalesTotals(
    lines.map((l) => ({ ...l, itemType: items.find((i) => i.id === l.itemId)?.type ?? null })),
    taxRate,
  );
}

const EMPTY_LINE: LineRow = {
  itemId: '',
  description: '',
  quantity: '',
  rate: '',
  taxable: true,
  restock: true,
};

// ---------------------------------------------------------------------------
// New Credit Memo Modal
// ---------------------------------------------------------------------------

interface NewMemoModalProps {
  open: boolean;
  /** wave2 sales (C1): memo being edited (null = new). */
  editing?: CreditMemoDetail | null;
  /** QB's Previous / Next / Revert / Journal toolbar (components/TransactionNav.tsx). */
  nav?: React.ReactNode;
  onClose: () => void;
  customers: Customer[];
  /** Quick Add put a new customer on the list. */
  onCustomerAdded?: (c: Customer) => void;
  /** Quick Add put a new item on the Item List. */
  onItemAdded?: (item: Item) => void;
  items: Item[];
  taxRates: TaxRate[];
  onCreated: () => void;
  /** Deep-link prefill from Customer Center (`?new=1&customerId=<id>`). */
  prefillCustomerId?: string | null;
}

function NewMemoModal({
  open,
  editing,
  onClose,
  customers,
  onCustomerAdded,
  items,
  onItemAdded,
  taxRates,
  onCreated,
  nav = null,
  prefillCustomerId = null,
}: NewMemoModalProps) {
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const returnAfterSaveRef = useRef(false);
  // Class list and jobs for the Class and Customer:Job fields.
  const [classes, setClasses] = useState<ClassRow[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    api
      .get<ClassRow[]>('/api/classes')
      .then((r) => live && setClasses(Array.isArray(r) ? r : []))
      .catch(() => live && setClasses([]));
    api
      .get<Job[]>('/api/jobs')
      .then((r) => live && setJobs(Array.isArray(r) ? r : []))
      .catch(() => live && setJobs([]));
    return () => {
      live = false;
    };
  }, [open]);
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
  /** The job picked in the Customer:Job field (lines without their own job take it). */
  const [headerJobId, setHeaderJobId] = useState('');
  const [classId, setClassId] = useState('');
  const [date, setDate] = useState(() => todayISO());
  const [memoNote, setMemoNote] = useState('');
  const [taxRateId, setTaxRateId] = useState('');
  const prefs = usePreferences();
  const salesTaxOn = prefs.company.salesTaxEnabled;
  const [lines, setLines] = useState<LineRow[]>([{ ...EMPTY_LINE }]);
  const [flags, setFlags] = useState<ShippingState>(EMPTY_SHIPPING);
  const [applications, setApplications] = useState<CreditMemoDetail['applications']>([]);
  const [saving, setSaving] = useState(false);
  const docNumber = useDocNumber('credit_memo', open, editing ? docNo(editing.refNumber, editing.memoNumber) : null);
  const dupConfirm = useDuplicateNumberConfirm();
  // Customer defaults (new credit memos): tax item / non-taxable tax code.
  const custDefaults = useCustomerSalesDefaults(open ? customerId : null);
  useEffect(() => {
    if (!custDefaults || editing) return;
    // A new memo never starts on a tax item that has been made inactive.
    setTaxRateId(custDefaults.taxable ? (activeTaxItemId(custDefaults.taxRateId, taxRates) ?? '') : '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [custDefaults]);
  // salesar: Customer Message (B8) and the per-line Sales Tax Code column (B9).
  const [customerMessageId, setCustomerMessageId] = useState('');
  // The customer's P.O. number (the template's P.O. Number field).
  const [poNumber, setPoNumber] = useState('');
  const customerMessages = useCustomerMessages(open);
  const taxCodes = useSalesTaxCodes(open);
  const customerTax = customerTaxStatus(custDefaults);

  useEffect(() => {
    if (open && !editing && prefillCustomerId) {
      setCustomerId(prefillCustomerId);
      setHeaderJobId('');
    }
  }, [open, editing, prefillCustomerId]);

  useEffect(() => {
    if (open && editing) {
      setCustomerId(editing.customerId);
      setHeaderJobId(editing.jobId ?? '');
      setClassId(editing.classId ?? '');
      setDate(editing.date.slice(0, 10));
      setMemoNote(editing.memo ?? '');
      setTaxRateId(editing.taxRateId ?? '');
      // The saved message shows even if it was made inactive since.
      setCustomerMessageId(editing.customerMessageId ?? '');
      setPoNumber(editing.poNumber ?? '');
      setFlags(shippingFromDoc(editing));
      setApplications(editing.applications ?? []);
      setLines(
        editing.lines.map((l) => ({
          itemId: l.itemId ?? '',
          accountId: l.accountId ?? null,
          description: l.description ?? '',
          quantity: String(Number(l.quantity)),
          rate: String(Number(l.rate)),
          taxable: l.taxable !== false,
          // Lines saved before codes have none: they show the standard code for `taxable`.
          salesTaxCodeId: l.salesTaxCodeId ?? '',
          // A line on the memo's own class / job follows the header (changing it moves the line).
          classId: l.classId && l.classId !== editing.classId ? l.classId : null,
          jobId: l.jobId && l.jobId !== editing.jobId ? l.jobId : null,
          restock: l.restock !== false,
          // Saved prices stay as they are; the badge still offers the current quote.
          rateManual: true,
          // Where the returned stock went back to (site / bin / serials / lot): an edit re-posts
          // the memo, and a line sent without them was restocked into the default site instead.
          inv: invFromLine(l),
        })),
      );
      return;
    }
    if (open) {
      setFlags(shippingFromDoc(null));
      setApplications([]);
      setCustomerId('');
      setHeaderJobId('');
      setClassId('');
      setDate(todayISO());
      setMemoNote('');
      setTaxRateId('');
      setCustomerMessageId('');
      setPoNumber('');
      setLines([{ ...EMPTY_LINE }]);
    }
  }, [open, editing]);

  async function unapply(applicationId: string) {
    if (!editing) return;
    try {
      await api.post(`/api/credit-memos/${editing.id}`, { action: 'unapply', applicationId });
      setApplications((prev) => prev.filter((a) => a.id !== applicationId));
      toast('Credit unapplied — the invoice is open again.', 'success');
      onCreated();
    } catch (err: unknown) {
      toast(err instanceof Error ? err.message : 'Could not unapply the credit.', 'danger');
    }
  }

  const itemMap = new Map(items.map((i) => [i.id, i]));

  function updateLine(idx: number, patch: Partial<LineRow>) {
    setLines((prev) => {
      const next = [...prev];
      const row = { ...next[idx], ...patch };
      if ('itemId' in patch && patch.itemId !== next[idx].itemId && !('accountId' in patch)) {
        row.accountId = null;
      }
      next[idx] = row;
      return next;
    });
  }

  /** Selecting an item pre-fills description/rate/taxable like the invoice modal. */
  function selectItem(idx: number, itemId: string, known?: Item) {
    // "Add a new item…" at the foot of the list: the line keeps what it had until the item exists.
    if (itemId === NEW_ITEM_OPTION) {
      setItemAsk({ idx });
      return;
    }
    // `known`: an item just added, which the form's list does not hold yet.
    const item = known ?? itemMap.get(itemId);
    if (!item) {
      updateLine(idx, { itemId: '' });
      return;
    }
    updateLine(idx, {
      itemId,
      description: lines[idx]?.description || item.name,
      // The base price shows at once; the customer's price level / price rules replace it below.
      rate: item.salesPrice ?? '',
      rateManual: false,
      // B9: the item's Sales Tax Code (else Tax / Non by its taxable flag).
      ...itemLineTaxCode(item, taxCodes),
      restock: true,
    });
    // A bundle becomes its parts, one line each (lib/bundleLines.ts): a return puts stock back
    // per inventory line, and a bundle left as one line returns none.
    if (isBundle(item)) {
      void expandBundleRow<LineRow>({
        bundle: item,
        idx,
        update: (fn) => setLines(fn),
        toLine: (c) => ({
          ...EMPTY_LINE,
          itemId: c.componentItemId,
          description: bundlePartDescription(item.name, c),
          quantity: bundlePartQuantity(c),
          rate: c.salesPrice ?? '0',
          ...itemLineTaxCode(itemMap.get(c.componentItemId) ?? { type: c.type, taxable: c.taxable }, taxCodes),
          rateManual: false,
          restock: true,
        }),
        notify: toast,
      });
    }
  }

  // Advanced pricing (B12): price rules / the customer's price level / customer prices per line,
  // from the same server engine the credit memo service re-runs on save.
  const quotes = usePriceQuotes(
    { customerId: customerId || null, date },
    // Each line's class too (the server prices class rules with it).
    lines.map((l) => ({ itemId: l.itemId || null, quantity: l.quantity || '1', classId: l.classId || classId || null })),
  );
  useEffect(() => {
    setLines((prev) => {
      let changed = false;
      const next = prev.map((l, i) => {
        const qt = quotes[i];
        if (!qt || l.rateManual || l.itemId !== qt.itemId || samePrice(l.rate, qt.price)) return l;
        changed = true;
        return { ...l, rate: String(Number(qt.price)) };
      });
      return changed ? next : prev;
    });
  }, [quotes]);

  const currentRate = taxRates.find((t) => t.id === taxRateId);
  // Editing with the same tax item: the rate the memo was charged at (what the server keeps).
  const selectedRate =
    currentRate && editing && editing.taxRateId === taxRateId && editing.taxRateValue ? { ...currentRate, rate: editing.taxRateValue } : currentRate;
  const itemType = (id: string) => itemMap.get(id)?.type ?? null;
  // Each line is taxed as its Sales Tax Code says (a non-taxable customer: nothing is taxed).
  const live = computeLiveTotals(
    withShownTaxable(lines.map((l) => ({ ...l, itemType: itemType(l.itemId) })), taxCodes, customerTax),
    items,
    selectedRate ? parseFloat(selectedRate.rate) || 0 : 0,
  );
  // QB's per-line "Tax" column (Sales Tax Code) only while sales tax is on (or the memo has a tax item).
  const showTaxColumn = salesTaxOn || !!taxRateId;
  const lineGridCols = showTaxColumn
    ? 'grid-cols-[minmax(110px,1fr)_minmax(110px,1fr)_64px_80px_72px_56px_32px]'
    : 'grid-cols-[minmax(110px,1fr)_minmax(110px,1fr)_64px_80px_56px_32px]';
  const liveSubtotal = live.subtotal;
  const liveTax = live.tax;
  const liveTotal = live.total;

  // Real-time non-blocking pre-save guardrails (duplicate credit memo, date typos, negative total, expense account).
  const [inspectEntryId, setInspectEntryId] = useState<string | null>(null);
  const guardrailAccountIds = useMemo(() => {
    const ids: string[] = [];
    for (const l of lines) {
      const item = l.itemId ? items.find((i) => i.id === l.itemId) : undefined;
      if (item && (item.type === 'subtotal' || item.type === 'payment' || item.type === 'sales_tax')) continue;
      const acctId = l.accountId || item?.incomeAccountId || null;
      if (acctId) ids.push(acctId);
    }
    return ids;
  }, [lines, items]);
  const guardrailCustomerName = useMemo(
    () => customers.find((c) => c.id === customerId)?.displayName ?? null,
    [customers, customerId],
  );
  const guardrails = useEntryGuardrails({
    kind: 'credit_memo',
    date,
    amount: liveTotal.toFixed(2),
    customerId: customerId || null,
    payeeName: guardrailCustomerName,
    accountIds: guardrailAccountIds,
    excludeDocId: editing?.id ?? null,
    enabled: open,
  });
  useEffect(() => {
    if (open) guardrails.resetDismissed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing?.id]);

  function addLine() {
    setLines((prev) => [...prev, { ...EMPTY_LINE }]);
  }

  // Quick Add: an item that is not on the Item List yet, set up without leaving the credit memo.
  /** The line the new item is for (null = the first blank line). */
  const [itemAsk, setItemAsk] = useState<{ idx: number | null } | null>(null);
  function placeNewItem(created: QuickAddedItem) {
    onItemAdded?.(created);
    const ask = itemAsk;
    setItemAsk(null);
    const blank = lines.findIndex((l) => !l.itemId && !l.description && !l.quantity && !l.rate);
    const idx = ask && ask.idx !== null && lines[ask.idx] ? ask.idx : blank;
    if (idx >= 0) {
      selectItem(idx, created.id, created);
      return;
    }
    setLines((prev) => [...prev, { ...EMPTY_LINE }]);
    selectItem(lines.length, created.id, created); // the row just added (updates apply in order)
  }

  // Advanced Inventory: sites/bins + scan-to-add.
  const adv = useAdvancedInventory(open);
  function addScannedItem(it: { id: string; name: string; salesPrice?: string | null }) {
    const item = itemMap.get(it.id);
    setLines((prev) => {
      const row: LineRow = {
        ...EMPTY_LINE,
        itemId: it.id,
        description: it.name,
        quantity: '1',
        rate: it.salesPrice ?? '',
        // B9: a scanned item's line starts on the item's Sales Tax Code, as when picked by hand.
        ...itemLineTaxCode(item, taxCodes),
      };
      const emptyIdx = prev.findIndex((l) => !l.itemId && !l.description && !l.quantity && !l.rate);
      if (emptyIdx >= 0) return prev.map((l, i) => (i === emptyIdx ? row : l));
      return [...prev, row];
    });
  }

  function removeLine(idx: number) {
    // Keep at least one line (mirrors the per-row remove button being disabled).
    setLines((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
  }

  // Line-grid keyboard ergonomics: Ctrl+Insert add / Ctrl+Delete remove / Enter down.
  const grid = useGridKeys({ addRow: addLine, removeRow: removeLine, disabled: saving });

  async function handleSubmit() {
    if (!customerId) { toast('Please select a customer.', 'danger'); return; }
    if (!date) { toast('Please enter a date.', 'danger'); return; }
    // A line with an item or description counts too (an item with no sales price was silently
    // dropped); messages number the rows as the user sees them.
    const used = lines.map((l, row) => ({ l, row })).filter(({ l }) => l.quantity || l.rate || l.itemId || l.description.trim());
    const validLines = used.map(({ l }) => l);
    if (validLines.length === 0) { toast('Add at least one line item.', 'danger'); return; }
    for (const { l, row } of used) {
      // A Subtotal item has no quantity or price (the server adds up the lines above it).
      if (itemType(l.itemId) === 'subtotal') continue;
      if (!l.quantity || parseFloat(l.quantity) <= 0) {
        toast(`Line ${row + 1}: quantity must be positive.`, 'danger'); return;
      }
      if (l.rate === '' || !Number.isFinite(parseFloat(l.rate)) || parseFloat(l.rate) < 0) {
        toast(`Line ${row + 1}: enter a rate (it cannot be negative).`, 'danger'); return;
      }
    }
    // Class tracking "Warn me when a transaction has no class": the memo's class covers every line
    // left blank (the server gives them the memo's class); without one, each line needs its own.
    // The form has no line Class column (a line's own class comes from the API or an import), so
    // the lines are counted only when one carries a class; otherwise the question names the memo.
    if (!confirmClassAssigned(classId || null, prefs, validLines.some((l) => l.classId) ? validLines : undefined)) return;

    setSaving(true);
    try {
      const body = {
        ...shippingPayload(flags, { shipping: false }),
        refNumber: docNumber.payload,
        customerId,
        date,
        memo: memoNote || null,
        taxRateId: taxRateId || null,
        // The memo's Class and Customer:Job (null clears a saved one on an edit).
        classId: classId || null,
        jobId: headerJobId || null,
        // B8: the Customer Message (null clears a saved one).
        customerMessageId: customerMessagePayload(customerMessageId),
        // The customer's P.O. number (null clears a saved one).
        poNumber: poNumber.trim() || null,
        lines: validLines.map((l) => ({
          itemId: l.itemId || null,
          ...(l.accountId ? { accountId: l.accountId } : {}),
          description: l.description || null,
          // A Subtotal item has no quantity or price: the server works out its amount.
          ...(itemType(l.itemId) === 'subtotal' ? { quantity: '1', rate: '0' } : { quantity: l.quantity, rate: l.rate }),
          // B9: the line's Sales Tax Code (the server decides taxability from it).
          ...lineTaxPayload({ ...l, itemType: itemType(l.itemId) }, taxCodes, customerTax),
          // Left out, the server gave every line the memo's class (P&L by Class moved on a memo edit).
          ...(l.classId ? { classId: l.classId } : {}),
          ...(l.jobId ? { jobId: l.jobId } : {}),
          restock: l.restock,
          ...(l.restock ? inventoryLinePayload(l.inv) : {}),
        })),
      };
      const saved = await dupConfirm.run((allowDuplicateNumber) =>
        editing
          ? api.patch<CreditMemo>(`/api/credit-memos/${editing.id}`, { ...body, allowDuplicateNumber })
          : api.post<CreditMemo>('/api/credit-memos', { ...body, allowDuplicateNumber }),
      );
      if (saved === undefined) return;
      if (editing) {
        toast(`Credit Memo #${docNo(saved.refNumber, saved.memoNumber)} updated.`, 'success');
      } else {
        toast(`Credit Memo #${docNo(saved.refNumber, saved.memoNumber)} created.`, 'success');
      }
      onCreated();
      onClose();
      if (returnAfterSaveRef.current && returnTarget) {
        returnAfterSaveRef.current = false;
        router.push(returnTarget.href);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create credit memo.';
      toast(msg, 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      size="lg"
      open={open}
      onClose={onClose}
      title={editing ? `Edit Credit Memo #${docNo(editing.refNumber, editing.memoNumber)}` : 'New Credit Memo'}
      footer={
        <>
          <MemorizeButton
            docType="credit_memo"
            shortcut={open}
            defaultName={customers.find((c) => c.id === customerId)?.displayName}
            getTemplate={() => {
              if (!customerId) return 'Pick a customer before memorizing.';
              const valid = lines.filter((l) => l.quantity || l.rate);
              if (valid.length === 0) return 'Add at least one line before memorizing.';
              // Lot / serial picks for restocked items are one-time and are not memorized.
              return {
                customerId,
                date,
                memo: memoNote || null,
                taxRateId: taxRateId || null,
                // Each entry keeps the Customer Message and every line's Sales Tax Code.
                customerMessageId: customerMessagePayload(customerMessageId),
                lines: valid.map((l) => ({
                  itemId: l.itemId || null,
                  ...(l.accountId ? { accountId: l.accountId } : {}),
                  description: l.description || null,
                  quantity: l.quantity,
                  rate: l.rate,
                  ...lineTaxPayload({ ...l, itemType: itemType(l.itemId) }, taxCodes, customerTax),
                  restock: l.restock,
                })),
              };
            }}
          />
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <SaveAndNewButton disabled={saving} />
          <Button
            data-shortcut="save-close"
            onClick={() => {
              returnAfterSaveRef.current = false;
              void handleSubmit();
            }}
            loading={saving}
          >
            Save &amp; Close
          </Button>
          <SaveAndReturnButton
            target={returnTarget}
            onClick={() => {
              returnAfterSaveRef.current = true;
              void handleSubmit();
            }}
            loading={saving}
          />
        </>
      }
    >
      <div className="space-y-4" data-qb-tab-order="">
        {nav}
        {editing && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            Saving changes re-posts this credit so your books stay balanced. Credit already applied
            or refunded stays used, so the new total can&apos;t be less than that.
          </div>
        )}
        {editing && applications.length > 0 && (
          <div className="rounded-lg border border-slate-100 p-3 text-sm">
            <p className="font-semibold text-navy mb-2">Applied to</p>
            <ul className="space-y-1">
              {applications.map((a) => (
                <li key={a.id} className="flex items-center justify-between">
                  <span>
                    Invoice #{a.invoiceRef || a.invoiceNumber} — {formatCurrency(a.amount)}
                    {a.paymentId ? <span className="text-navy/40"> (with a payment)</span> : null}
                  </span>
                  {!a.paymentId && (
                    <Button variant="ghost" size="sm" onClick={() => unapply(a.id)}>
                      Unapply
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {/* Customer:Job */}
        <div>
          <Label htmlFor="cm-customer">Customer:Job *</Label>
          <NameField
            id="cm-customer"
            nameType="customer"
            value={headerJobId && jobs.some((j) => j.id === headerJobId) ? `job:${headerJobId}` : customerId}
            choices={customerChoices}
            onChange={(v) => {
              const job = v.startsWith('job:') ? jobs.find((j) => `job:${j.id}` === v) : undefined;
              if (v.startsWith('job:') && !job?.customerId) return;
              const id = job?.customerId ?? v;
              // Lines' jobs (no column here) belong to the old customer: another one drops them.
              if (id !== customerId) setLines((prev) => prev.map((l) => (l.jobId ? { ...l, jobId: null } : l)));
              setCustomerId(id);
              setHeaderJobId(job?.id ?? '');
            }}
            onAdded={(n) => onCustomerAdded?.({ id: n.id, displayName: n.label })}
            placeholder="Type a customer name…"
            autoFocus
          />
        </div>

        {/* Class (hidden while "Use class tracking" is off, as in QB; a saved class still shows) */}
        {(prefs.company.classTrackingEnabled || classId) && (
          <div>
            <Label htmlFor="cm-class">Class</Label>
            <Select id="cm-class" value={classId} onChange={(e) => setClassId(e.target.value)}>
              <option value="">No class</option>
              {classes
                .filter((c) => c.isActive !== false || c.id === classId)
                .map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
            </Select>
          </div>
        )}

        {/* Credit No. + Date */}
        <div className="grid grid-cols-2 gap-3">
          <DocNumberField id="cm-number" label="Credit No." value={docNumber.value} onChange={docNumber.setValue} />
          <div>
            <Label htmlFor="cm-date">Date *</Label>
            <DateInput
              id="cm-date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
        </div>

        {/* The customer's P.O. number, as on the invoice (printed in the P.O. Number field). */}
        <div>
          <Label htmlFor="cm-po">P.O. Number (optional)</Label>
          <Input id="cm-po" value={poNumber} maxLength={100} onChange={(e) => setPoNumber(e.target.value)} />
        </div>

        {/* Line items */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <Label className="mb-0">Line Items</Label>
            <div className="flex items-center gap-3">
              <BarcodeScanInput onItem={addScannedItem} />
              <NewItemLink onClick={() => setItemAsk({ idx: null })} />
              <button
                type="button"
                onClick={addLine}
                className="text-electric hover:text-electric/80 flex items-center gap-1 text-sm font-medium"
              >
                <PlusCircle className="h-4 w-4" /> Add line
              </button>
            </div>
          </div>

          {/* Nothing on the Item List yet: offer to set the first item up right here. */}
          {items.length === 0 && <NoItemsPrompt what="credit memo" onSetUp={() => setItemAsk({ idx: null })} />}
          <ItemQuickAddModal
            open={itemAsk !== null}
            name=""
            firstItem={items.length === 0}
            salesTaxOn={salesTaxOn}
            onClose={() => setItemAsk(null)}
            onCreated={placeNewItem}
          />

          <div className="rounded-lg border border-slate-200 overflow-hidden" onKeyDown={grid.onKeyDown}>
            <div className={`grid ${lineGridCols} gap-2 bg-slate-50 px-3 py-2 text-xs font-semibold text-navy/60 border-b border-slate-200`}>
              <span>Item</span>
              <span>Description</span>
              <span>Qty</span>
              <span>Rate</span>
              {showTaxColumn && <span title="Sales tax code: taxable or non-taxable">Tax</span>}
              <span title="Return inventory to stock (uncheck for damaged write-off)">Restock</span>
              <span />
            </div>
            {lines.map((line, idx) => {
              const lineItem = line.itemId ? itemMap.get(line.itemId) : undefined;
              const isInventory = lineItem?.type === 'inventory';
              return (
                <div
                  key={idx}
                  data-grid-row
                  className={`grid ${lineGridCols} gap-2 items-center px-3 py-2 border-b border-slate-100 last:border-b-0`}
                >
                  <Select
                    value={line.itemId}
                    onChange={(e) => selectItem(idx, e.target.value)}
                    aria-label={`Line ${idx + 1} item`}
                  >
                    <option value="">— No item —</option>
                    {items.map((it) => (
                      <option key={it.id} value={it.id}>{it.name}</option>
                    ))}
                    <option value={NEW_ITEM_OPTION}>+ Add a new item…</option>
                  </Select>
                  <Input
                    placeholder="Description"
                    value={line.description}
                    onChange={(e) => updateLine(idx, { description: e.target.value })}
                  />
                  <AmountInput
                    aria-label={`Line ${idx + 1} quantity`}
                    placeholder="1"
                    value={line.quantity}
                    onChange={(e) => updateLine(idx, { quantity: e.target.value })}
                  />
                  <div>
                    <AmountInput
                      placeholder="0.00"
                      aria-label={`Line ${idx + 1} rate`}
                      value={line.rate}
                      onChange={(e) => updateLine(idx, { rate: e.target.value, rateManual: true })}
                    />
                    <PriceSourceBadge
                      quote={quotes[idx]}
                      rate={line.rate}
                      onUseQuoted={(price) => updateLine(idx, { rate: String(Number(price)), rateManual: false })}
                    />
                  </div>
                  {showTaxColumn && (
                    <LineTaxCodeCell
                      row={{ ...line, itemType: lineItem?.type ?? null }}
                      codes={taxCodes}
                      customer={customerTax}
                      label={`Line ${idx + 1} sales tax code`}
                      onChange={(p) => updateLine(idx, p)}
                    />
                  )}
                  <span className="flex items-center justify-center">
                    {isInventory ? (
                      <input
                        type="checkbox"
                        checked={line.restock}
                        onChange={(e) => updateLine(idx, { restock: e.target.checked })}
                        className="h-4 w-4 accent-electric"
                        aria-label={`Line ${idx + 1} restock`}
                        title="Checked: return to stock. Unchecked: damaged write-off (cost stays in COGS)."
                      />
                    ) : (
                      <span className="text-navy/20 text-xs">—</span>
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                    disabled={lines.length === 1}
                    className="text-navy/30 hover:text-red-500 disabled:opacity-20 transition-colors flex items-center justify-center"
                    aria-label="Remove line"
                  >
                    <MinusCircle className="h-4 w-4" />
                  </button>
                  {line.restock && (
                    <InventoryLineFields
                      className="col-span-full"
                      adv={adv}
                      item={lineItem}
                      quantity={line.quantity}
                      direction="in"
                      value={line.inv}
                      onChange={(inv) => updateLine(idx, { inv })}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* QB "Customer Message" under the lines: printed on the credit memo. */}
        <CustomerMessageField
          id="cm-message"
          value={customerMessageId}
          onChange={setCustomerMessageId}
          messages={customerMessages}
        />

        {/* Tax rate */}
        {/* Hidden while "Charge sales tax" is off (QB removes tax from forms); an old document keeps its tax. */}
        {(salesTaxOn || taxRateId) && (<div>
          <Label htmlFor="cm-taxrate">Sales Tax Rate</Label>
          <Select
            id="cm-taxrate"
            value={taxRateId}
            onChange={(e) => setTaxRateId(e.target.value)}
          >
            <option value="">No tax</option>
            {/* Active items, plus the memo's own item if it has been made inactive since. */}
            {taxItemChoices(taxRates, taxRateId).map((t) => (
              <option key={t.id} value={t.id}>
                {taxItemLabel(t)}
              </option>
            ))}
          </Select>
        </div>)}

        {/* Memo note */}
        <div>
          <Label htmlFor="cm-note">Memo / Note</Label>
          <Input
            id="cm-note"
            placeholder="Optional internal note…"
            value={memoNote}
            onChange={(e) => setMemoNote(e.target.value)}
          />
        </div>

        <ShippingSection value={flags} onChange={setFlags} showShipping={false} idPrefix="cm" />
        {dupConfirm.dialog}

        <EntryGuardrailsBanner
          warnings={guardrails.warnings}
          onDismiss={guardrails.dismiss}
          onInspectEntry={(id) => setInspectEntryId(id)}
        />

        {/* Live totals */}
        <div className="rounded-lg bg-navy/5 px-4 py-3 space-y-1">
          <div className="flex items-center justify-between text-sm text-navy/60">
            <span>Subtotal</span>
            <span className="tabular-nums">{formatCurrency(liveSubtotal.toFixed(2))}</span>
          </div>
          <div className="flex items-center justify-between text-sm text-navy/60">
            <span>Sales Tax{selectedRate ? ` (${(parseFloat(selectedRate.rate) * 100).toFixed(2)}%)` : ''}</span>
            <span className="tabular-nums">{formatCurrency(liveTax.toFixed(2))}</span>
          </div>
          <div className="flex items-center justify-between pt-1 border-t border-navy/10">
            <span className="text-sm font-semibold text-navy/70">Credit Total</span>
            <span className="text-lg font-bold text-navy tabular-nums">
              {formatCurrency(liveTotal.toFixed(2))}
            </span>
          </div>
        </div>
      </div>
      <AttachmentPanel className="mt-4" entityType="credit_memo" entityId={editing?.id} />
      <EntryDetailModal entryId={inspectEntryId} back="/credit-memos" onClose={() => setInspectEntryId(null)} />
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Apply to Invoice Modal
// ---------------------------------------------------------------------------

interface ApplyModalProps {
  open: boolean;
  memo: CreditMemo | null;
  onClose: () => void;
  onApplied: () => void;
}

function ApplyModal({ open, memo, onClose, onApplied }: ApplyModalProps) {
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [invoiceId, setInvoiceId] = useState('');
  const [amount, setAmount] = useState('');
  const [applying, setApplying] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open || !memo) return;
    setInvoiceId('');
    setAmount('');
    setLoading(true);
    api.get<Invoice[]>(`/api/invoices?customerId=${memo.customerId}`)
      .then((list) => setInvoices(list.filter((i) => i.status !== 'void' && i.status !== 'paid')))
      .catch(() => toast('Failed to load invoices.', 'danger'))
      .finally(() => setLoading(false));
  }, [open, memo]);

  // Pre-fill amount from selected invoice's balanceDue capped by unapplied
  useEffect(() => {
    if (!invoiceId || !memo) return;
    const inv = invoices.find((i) => i.id === invoiceId);
    if (!inv) return;
    const cap = Math.min(Number(inv.balanceDue), Number(memo.unapplied));
    setAmount(cap.toFixed(2));
  }, [invoiceId, invoices, memo]);

  async function handleApply() {
    if (!memo) return;
    if (!invoiceId) { toast('Select an invoice.', 'danger'); return; }
    if (!amount || parseFloat(amount) <= 0) { toast('Enter a valid amount.', 'danger'); return; }

    setApplying(true);
    try {
      await api.post(`/api/credit-memos/${memo.id}`, {
        action: 'apply',
        invoiceId,
        amount,
      });
      toast('Credit applied to invoice.', 'success');
      onApplied();
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to apply credit.';
      toast(msg, 'danger');
    } finally {
      setApplying(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Apply Credit Memo #${docNo(memo?.refNumber, memo?.memoNumber ?? '')}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={applying}>Cancel</Button>
          <Button onClick={handleApply} loading={applying} disabled={loading}>
            Apply Credit
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {memo && (
          <div className="rounded-lg bg-emerald/10 border border-emerald/30 px-4 py-3 text-sm text-navy/80">
            Unapplied balance:{' '}
            <span className="font-bold">{formatCurrency(memo.unapplied)}</span>
          </div>
        )}

        <div>
          <Label htmlFor="apply-inv">Invoice to Apply To *</Label>
          {loading ? (
            <div className="flex items-center gap-2 py-2 text-sm text-navy/40">
              <Spinner className="h-4 w-4" /> Loading invoices…
            </div>
          ) : invoices.length === 0 ? (
            <p className="text-sm text-navy/40 py-2">No open invoices for this customer.</p>
          ) : (
            <Select
              id="apply-inv"
              value={invoiceId}
              onChange={(e) => setInvoiceId(e.target.value)}
            >
              <option value="">Select an invoice…</option>
              {invoices.map((inv) => (
                <option key={inv.id} value={inv.id}>
                  #{inv.refNumber || inv.invoiceNumber} — Balance: {formatCurrency(inv.balanceDue)}
                </option>
              ))}
            </Select>
          )}
        </div>

        <div>
          <Label htmlFor="apply-amt">Amount to Apply *</Label>
          <AmountInput
            id="apply-amt"
            placeholder="0.00"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Refund Modal — issue a refund check for the unapplied balance
// ---------------------------------------------------------------------------

interface RefundModalProps {
  open: boolean;
  memo: CreditMemo | null;
  accounts: Account[];
  onClose: () => void;
  onRefunded: () => void;
}

function RefundModal({ open, memo, accounts, onClose, onRefunded }: RefundModalProps) {
  const [bankAccountId, setBankAccountId] = useState('');
  const [amount, setAmount] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open && memo) {
      setBankAccountId('');
      setAmount(Number(memo.unapplied).toFixed(2));
    }
  }, [open, memo]);

  // The accounts the server accepts (no A/R, inventory, Undeposited Funds or Retainage Receivable).
  const bankAccounts = accounts.filter((a) => isCustomerRefundSourceAccount({ type: a.type, subtype: a.subtype ?? null, code: a.code }));

  async function handleRefund() {
    if (!memo) return;
    if (!bankAccountId) { toast('Select a bank account.', 'danger'); return; }
    if (!amount || parseFloat(amount) <= 0) { toast('Enter a valid refund amount.', 'danger'); return; }

    setSaving(true);
    try {
      await api.post(`/api/credit-memos/${memo.id}`, {
        action: 'refund',
        bankAccountId,
        amount,
      });
      toast('Refund check recorded.', 'success');
      onRefunded();
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to record refund.';
      toast(msg, 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Refund Credit Memo #${docNo(memo?.refNumber, memo?.memoNumber ?? '')}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={handleRefund} loading={saving}>
            Record Refund
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {memo && (
          <div className="rounded-lg bg-emerald/10 border border-emerald/30 px-4 py-3 text-sm text-navy/80">
            Unapplied balance available to refund:{' '}
            <span className="font-bold">{formatCurrency(memo.unapplied)}</span>
          </div>
        )}

        <div>
          <Label htmlFor="refund-bank">Refund From (Bank Account) *</Label>
          <Select
            id="refund-bank"
            value={bankAccountId}
            onChange={(e) => setBankAccountId(e.target.value)}
          >
            <option value="">Select a bank account…</option>
            {bankAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} — {a.name}
              </option>
            ))}
          </Select>
        </div>

        <div>
          <Label htmlFor="refund-amt">Refund Amount *</Label>
          <AmountInput
            id="refund-amt"
            placeholder="0.00"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function CreditMemosPage() {
  // useNewParam / useFocusId read the URL (useSearchParams), which needs a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <CreditMemosPageContent />
    </Suspense>
  );
}

function CreditMemosPageContent() {
  const [memos, setMemos] = useState<CreditMemo[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [taxRates, setTaxRates] = useState<TaxRate[]>([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);

  const [applyTarget, setApplyTarget] = useState<CreditMemo | null>(null);
  const [refundTarget, setRefundTarget] = useState<CreditMemo | null>(null);
  const [voidTarget, setVoidTarget] = useState<CreditMemo | null>(null);
  const [editTarget, setEditTarget] = useState<CreditMemoDetail | null>(null);
  /** Remounts the form: Revert / Clear, and moving to another credit memo (Previous / Next). */
  const [formKey, setFormKey] = useState(0);

  // QuickZoom from a report line (/reports/open → ?open=<id>): open that credit memo.
  useOpenParam((id) => void openEdit({ id } as CreditMemo), !loading);

  const [loadingEditId, setLoadingEditId] = useState<string | null>(null);
  const [prefillCustomerId, setPrefillCustomerId] = useState<string | null>(null);

  async function openEdit(m: CreditMemo) {
    setLoadingEditId(m.id);
    try {
      setEditTarget(await api.get<CreditMemoDetail>(`/api/credit-memos/${m.id}`));
    } catch (err: unknown) {
      toast(err instanceof Error ? err.message : 'Could not open the credit memo.', 'danger');
    } finally {
      setLoadingEditId(null);
    }
  }
  const [voiding, setVoiding] = useState(false);
  const nav = useAdjacentTransactions(memos, editTarget?.id ?? null, (m) => m.date, (m) => m.memoNumber);
  async function goTo(m: CreditMemo) {
    await openEdit(m);
    setShowNew(false);
    setFormKey((k) => k + 1);
  }

  const customerMap = Object.fromEntries(customers.map((c) => [c.id, c.displayName]));

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const [memoList, custList, acctList, itemRes, rateList] = await Promise.all([
        api.get<CreditMemo[]>('/api/credit-memos'),
        api.get<Customer[]>('/api/customers'),
        api.get<Account[]>('/api/accounts').catch(() => [] as Account[]),
        api.get<{ items: Item[] }>('/api/items').catch(() => ({ items: [] as Item[] })),
        // Inactive items too: an edited memo still shows (and taxes at) its saved item.
        api.get<TaxRate[]>('/api/tax-rates?includeInactive=true').catch(() => [] as TaxRate[]),
      ]);
      setMemos(memoList);
      setCustomers(custList);
      setAccounts(Array.isArray(acctList) ? acctList : []);
      setItems(Array.isArray(itemRes?.items) ? itemRes.items : []);
      setTaxRates(Array.isArray(rateList) ? rateList : []);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load credit memos.';
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Keyboard shortcuts / Quick Actions / Customer Center land here with ?new=1[&customerId=<id>];
  // drill-downs (Inventory Center, Client Data Review, transaction log) with ?focus=<id>.
  useNewParam((params) => {
    setEditTarget(null);
    setPrefillCustomerId(params.get('customerId'));
    setShowNew(true);
  });
  const [focusedId, setFocusedId] = useState<string | null>(null);
  useFocusId(true, (id) => {
    setFocusedId(id);
    void openEdit({ id } as CreditMemo);
  });

  async function handleVoid() {
    if (!voidTarget) return;
    setVoiding(true);
    try {
      await api.del(`/api/credit-memos/${voidTarget.id}`);
      toast(`Credit Memo #${docNo(voidTarget.refNumber, voidTarget.memoNumber)} voided.`, 'success');
      setVoidTarget(null);
      fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to void credit memo.';
      toast(msg, 'danger');
    } finally {
      setVoiding(false);
    }
  }

  const totalUnapplied = memos
    .filter((m) => m.status !== 'void')
    .reduce((s, m) => s + Number(m.unapplied), 0);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Credit Memos"
        icon={RotateCcw}
        action={
          <Button onClick={() => setShowNew(true)}>
            <Plus className="h-4 w-4" /> New Credit Memo
          </Button>
        }
      />

      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-20 text-navy/40">
            <Spinner className="h-6 w-6" />
          </div>
        ) : memos.length === 0 ? (
          <EmptyState
            icon={RotateCcw}
            title="No credit memos yet"
            message="Create your first credit memo to get started."
            action={
              <Button onClick={() => setShowNew(true)}>
                <Plus className="h-4 w-4" /> New Credit Memo
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <Tr>
                <Th>Memo #</Th>
                <Th>Customer</Th>
                <Th>Date</Th>
                <Th numeric>Total</Th>
                <Th numeric>Unapplied</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </Tr>
            </thead>
            <tbody>
              {memos.map((m) => (
                <Tr
                  key={m.id}
                  data-source-ref={`credit_memo:${m.id}`}
                  data-row-open={m.status !== 'void' ? '' : undefined}
                  onDoubleClick={() => {
                    if (m.status !== 'void') void openEdit(m);
                  }}
                  className={`${m.status !== 'void' ? 'cursor-pointer' : ''}${m.id === focusedId ? ' bg-electric/10' : ''}`.trim() || undefined}
                >
                  <Td className="font-semibold text-navy">#{docNo(m.refNumber, m.memoNumber)}</Td>
                  <Td>{customerMap[m.customerId] ?? '—'}</Td>
                  <Td className="text-navy/70">{formatDate(m.date)}</Td>
                  <Td numeric className="font-medium">
                    {formatCurrency(m.total)}
                  </Td>
                  <Td numeric className="font-medium">
                    {formatCurrency(m.unapplied)}
                  </Td>
                  <Td>
                    <Badge tone={statusTone(m.status)}>{statusLabel(m.status)}</Badge>
                  </Td>
                  <Td className="text-right">
                    <span className="inline-flex items-center gap-1">
                      {m.status !== 'void' && <FormSendButtons kind="credit_memo" id={m.id} />}
                      {m.status !== 'void' && (
                        <Button
                          variant="ghost"
                          size="sm"
                          title="Edit credit memo"
                          aria-label="Edit credit memo"
                          loading={loadingEditId === m.id}
                          onClick={() => openEdit(m)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      {m.status === 'open' && Number(m.unapplied) > 0 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setApplyTarget(m)}
                          title="Apply to Invoice"
                        >
                          Apply
                        </Button>
                      )}
                      {m.status !== 'void' && Number(m.unapplied) > 0 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setRefundTarget(m)}
                          title="Refund by check"
                        >
                          Refund
                        </Button>
                      )}
                      {m.status !== 'void' && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setVoidTarget(m)}
                          className="text-red-500 hover:bg-red-50"
                          title="Void credit memo"
                        >
                          Void
                        </Button>
                      )}
                    </span>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {memos.length > 0 && !loading && (
        <div className="mt-4 flex gap-6 text-sm text-navy/50">
          <span>
            {memos.length} credit memo{memos.length !== 1 ? 's' : ''}
          </span>
          <span>
            Total unapplied:{' '}
            <span className="font-semibold text-navy/70">
              {formatCurrency(totalUnapplied.toFixed(2))}
            </span>
          </span>
        </div>
      )}

      <NewMemoModal
        key={formKey}
        nav={
          <TransactionNav
            sourceRef={editTarget ? `credit_memo:${editTarget.id}` : null}
            onPrevious={nav.prev ? () => void goTo(nav.prev!) : null}
            onNext={nav.next ? () => void goTo(nav.next!) : null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`${formKey}:${editTarget?.id ?? 'new'}`}
          />
        }
        open={showNew || !!editTarget}
        editing={editTarget}
        prefillCustomerId={editTarget ? null : prefillCustomerId}
        onClose={() => {
          setShowNew(false);
          setEditTarget(null);
          setPrefillCustomerId(null);
        }}
        customers={customers}
        onCustomerAdded={(c) => setCustomers((prev) => [...prev, c])}
        items={items}
        onItemAdded={(it) => setItems((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]))}
        taxRates={taxRates}
        onCreated={fetchData}
      />

      <ApplyModal
        open={!!applyTarget}
        memo={applyTarget}
        onClose={() => setApplyTarget(null)}
        onApplied={fetchData}
      />

      <RefundModal
        open={!!refundTarget}
        memo={refundTarget}
        accounts={accounts}
        onClose={() => setRefundTarget(null)}
        onRefunded={fetchData}
      />

      <ConfirmDialog
        open={!!voidTarget}
        title="Void Credit Memo"
        message={
          <>
            Are you sure you want to void{' '}
            <strong>Credit Memo #{docNo(voidTarget?.refNumber, voidTarget?.memoNumber)}</strong>? This will reverse the GL
            entry and cannot be undone.
          </>
        }
        confirmLabel="Void Credit Memo"
        tone="danger"
        loading={voiding}
        onConfirm={handleVoid}
        onClose={() => setVoidTarget(null)}
      />
    </main>
  );
}
