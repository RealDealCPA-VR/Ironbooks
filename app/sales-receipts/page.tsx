'use client';

import { Fragment, Suspense, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { Receipt, Plus, Trash2, PlusCircle, MinusCircle, Pencil } from 'lucide-react';
import { ItemQuickAddModal, NEW_ITEM_OPTION, NewItemLink, NoItemsPrompt, type QuickAddedItem } from '@/components/ItemQuickAddModal';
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
  toast, toastError,
  useGridKeys,
} from '@/components/ui';
import { Help } from '@/components/Help';
import { api } from '@/lib/client';
import { bundlePartDescription, bundlePartQuantity, expandBundleRow, isBundle } from '@/lib/bundleLines';
// purchbank: a reconciled receipt deposited to the bank asks QB's "Change it anyway?" first.
import { saveWithReconciledCheck } from '@/lib/purchasesClient';
import { useFocusId, useNewParam } from '@/lib/useFocusParam';
import { useOpenParam } from '@/lib/useOpenParam';
import { todayISO } from '@/lib/dates';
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
import { isDepositTargetAccount, isUndepositedFunds } from '@/lib/accountTypes';
import { usePriceQuotes, samePrice } from '@/lib/usePriceQuotes';
import { PriceSourceBadge } from '@/components/PriceSourceBadge';
import {
  EMPTY_SHIPPING,
  FormSendButtons,
  ShippingSection,
  type ShippingState,
  shippingFromDoc,
  shippingPayload,
  useCustomerSalesDefaults,
  defaultShipToState,
} from '@/components/sales/SalesExtras';
import {
  DocNumberField,
  docNo,
  useDocNumber,
  useDuplicateNumberConfirm,
} from '@/components/sales/DocNumberField';
// wave2 prefs: Payments > default deposit account; Memorize (Ctrl+M)
import { usePreferences } from '@/lib/usePreferences';
import { confirmClassAssigned } from '@/lib/formPrefs';
import MemorizeButton from '@/components/MemorizeButton';
import { recallNote, useSmartDefaults } from '@/lib/useSmartDefaults';
import { recallNumber, recallQuantity } from '@/lib/smartDefaults';
// cmdbar: forms accept a prefill from the Ctrl+K command bar.
import PrefillNotice from '@/components/PrefillNotice';
import { previewSalesTotals } from '@/lib/salesLineMath';
import { usePrefill } from '@/lib/commands/usePrefill';
import type { FormPrefill } from '@/lib/commands/prefill';
import { TransactionNav, useAdjacentTransactions } from '@/components/TransactionNav';
import AttachmentPanel from '@/components/AttachmentPanel'; // J9 Doc Center
// salesar (B7 / B8 / B9): Payment Method list, Customer Message and the per-line Sales Tax Code.
import {
  CustomerMessageField,
  LineTaxCodeCell,
  PaymentMethodField,
  customerTaxStatus,
  useCustomerMessages,
  usePaymentMethods,
  useSalesTaxCodes,
} from '@/components/sales/FormLists';
import {
  type CustomerTaxStatus,
  type TaxCodeEntry,
  activeTaxItemId,
  customerMessagePayload,
  defaultPaymentMethodValue,
  filledLineTaxCode,
  itemLineTaxCode,
  lineTaxPayload,
  paymentMethodDisplay,
  paymentMethodPayload,
  paymentMethodValue,
  taxItemChoices,
  taxItemLabel,
  withShownTaxable,
} from '@/lib/salesFormListsClient';
import { SaveAndNewButton } from '@/components/FormShortcuts';
import { useReturnTarget } from '@/lib/useReturnTarget';
import SaveAndReturnButton from '@/components/SaveAndReturnButton';
import {
  ReconciledAllocationBadge,
  ReconciledLockBanner,
  reconciledAllocationDelta,
} from '@/components/ReconciledLockBanner';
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

/** GET /api/jobs: a job under its customer (the Customer:Job field). */
interface Job {
  id: string;
  name: string;
  customerId: string | null;
}

interface Item {
  id: string;
  name: string;
  type: string;
  salesPrice: string | null;
  incomeAccountId?: string | null;
  taxable?: boolean;
  /** salesar (B9): the item's Sales Tax Code (a picked item defaults the line to it). */
  salesTaxCodeId?: string | null;
  trackingMode?: string | null;
}

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string | null;
}

interface TaxRate {
  id: string;
  name: string;
  rate: string;
  /** false = made inactive (offered only on a receipt that already has it). */
  isActive?: boolean | null;
}

interface SalesReceipt {
  id: string;
  receiptNumber: number;
  /** Sale No. the user typed / sees. */
  refNumber?: string | null;
  customerId: string | null;
  customerName: string | null;
  date: string;
  /** Payment method type (cash, check, credit_card, ...). */
  method: string;
  /** salesar (B7): the Payment Method list entry ("Visa"); null on receipts saved with a bare type. */
  paymentMethodId?: string | null;
  reference: string | null;
  subtotal: string;
  taxAmount: string;
  total: string;
  status: 'paid' | 'void' | string;
}

/** GET /api/sales-receipts/:id (used to prefill the edit form, wave2 sales C1). */
interface SalesReceiptDetail extends SalesReceipt {
  depositAccountId: string | null;
  taxRateId: string | null;
  /** The rate the receipt was charged at (an edit keeping the same tax item keeps it). */
  taxRateValue?: string | null;
  classId?: string | null;
  memo: string | null;
  shipDate?: string | null;
  shipVia?: string | null;
  fob?: string | null;
  trackingNumber?: string | null;
  poNumber?: string | null;
  shipTo?: Record<string, string> | null;
  toBePrinted?: boolean;
  toBeEmailed?: boolean;
  /** salesar (B8): Customer Message list entry printed at the foot of the receipt. */
  customerMessageId?: string | null;
  reconciled?: { isReconciled: true; statementDate: string; glAccountName: string; reconciledAmount: string } | null;
  lines: Array<{
    itemId: string | null;
    accountId?: string | null;
    description: string | null;
    quantity: string;
    rate: string;
    taxable: boolean;
    /** salesar (B9): the line's Sales Tax Code (null on lines saved before codes: shown by `taxable`). */
    salesTaxCodeId?: string | null;
    /** Customer:Job the line's income counts toward (job costing). */
    jobId?: string | null;
    // Advanced Inventory detail (present only when stored for the line)
    siteId?: string | null;
    binId?: string | null;
    serialNumbers?: string[] | null;
    lotNumber?: string | null;
    lotExpiration?: string | null;
  }>;
}

interface LineRow {
  itemId: string;
  /** The line's own income/offset account: round-tripped through an edit and cleared when itemId changes (B1-1). */
  accountId?: string | null;
  description: string;
  quantity: string;
  rate: string;
  taxable: boolean;
  /** salesar (B9): the line's Sales Tax Code ('' / absent = the standard code for `taxable`). */
  salesTaxCodeId?: string;
  /** A job of its own, other than the receipt's Customer:Job (only from a receipt saved so). */
  jobId?: string | null;
  /** Advanced Inventory: site / bin / serials / lot the stock is sold from. */
  inv?: InvDetail;
  /** Advanced pricing: the user typed the rate (automatic prices leave it alone). */
  rateManual?: boolean;
  /** Set while this row's bundle is loading its parts (lib/bundleLines.ts). */
  expandingBundle?: string;
}

const EMPTY_LINE: LineRow = { itemId: '', description: '', quantity: '', rate: '', taxable: true };

/**
 * Same item-type math as the service: discount items subtract, subtotal items add nothing; each
 * line is taxed as its Sales Tax Code says (a non-taxable customer: nothing is taxed).
 */
function computeTotals(
  lines: LineRow[],
  taxRate: TaxRate | undefined,
  items: Item[],
  taxCodes: TaxCodeEntry[],
  customerTax: CustomerTaxStatus | null,
) {
  const { subtotal, tax, total } = previewSalesTotals(
    withShownTaxable(
      lines.map((l) => ({ ...l, itemType: items.find((i) => i.id === l.itemId)?.type ?? null })),
      taxCodes,
      customerTax,
    ),
    taxRate ? parseFloat(taxRate.rate) || 0 : 0,
  );
  return { subtotal, tax, total };
}

// ---------------------------------------------------------------------------
// New Sales Receipt Modal
// ---------------------------------------------------------------------------

interface NewReceiptModalProps {
  open: boolean;
  /** wave2 sales (C1): receipt being edited (null = new). */
  editing?: SalesReceiptDetail | null;
  /** QB's Previous / Next / Revert / Journal toolbar (components/TransactionNav.tsx). */
  nav?: React.ReactNode;
  onClose: () => void;
  customers: Customer[];
  items: Item[];
  /** Quick Add put a new item on the Item List. */
  onItemAdded?: (item: Item) => void;
  accounts: Account[];
  taxRates: TaxRate[];
  onCreated: () => void;
  /** cmdbar: values from the command bar for a NEW receipt (the user still reviews and saves). */
  prefill?: FormPrefill | null;
}

function NewReceiptModal({
  open,
  editing,
  onClose,
  customers,
  items,
  onItemAdded,
  accounts,
  taxRates,
  onCreated,
  prefill = null,
  nav = null,
}: NewReceiptModalProps) {
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const returnAfterSaveRef = useRef(false);
  // QB lists bank, Undeposited Funds and other current assets in "Deposit to" — never A/R.
  const depositAccounts = accounts.filter((a) => isDepositTargetAccount(a));
  const undepositedFunds = depositAccounts.find((a) => isUndepositedFunds(a)) ?? depositAccounts.find((a) => a.code === '1050');
  const prefs = usePreferences();
  // Preferences > Payments: Undeposited Funds, or the Checking default deposit account.
  const defaultDepositId = (() => {
    const def = prefs.company.defaultDepositAccountId;
    if (!prefs.company.useUndepositedFunds && def && depositAccounts.some((a) => a.id === def)) return def;
    return undepositedFunds?.id ?? '';
  })();

  const [customerId, setCustomerId] = useState('');
  /** The job picked in the Customer:Job field: every line without a job of its own counts toward it. */
  const [headerJobId, setHeaderJobId] = useState('');
  const [jobs, setJobs] = useState<Job[]>([]);
  const [date, setDate] = useState(() => todayISO());
  // B7: the Payment Method picker value (`pm:<entry id>` / `type:<type>`; '' = the default "Cash"
  // entry, resolved once the list has loaded).
  const [pmValue, setPmValue] = useState('');
  const paymentMethods = usePaymentMethods(open);
  const paymentMethod = pmValue || defaultPaymentMethodValue(paymentMethods);
  const [depositAccountId, setDepositAccountId] = useState('');
  const [reference, setReference] = useState('');
  const [taxRateId, setTaxRateId] = useState('');
  const [classId, setClassId] = useState('');
  const [classes, setClasses] = useState<Array<{ id: string; name: string }>>([]);
  const [memo, setMemo] = useState('');
  const [lines, setLines] = useState<LineRow[]>([{ ...EMPTY_LINE }]);
  const [ship, setShip] = useState<ShippingState>(EMPTY_SHIPPING);
  // Smart defaults (lib/useSmartDefaults.ts): default date + recall the customer's last receipt.
  const smart = useSmartDefaults('sales_receipt');
  const [recallText, setRecallText] = useState('');
  /** Tax item recalled from the last receipt — wins over the customer's default tax item. */
  const recalledTaxRef = useRef<string | null>(null);
  const [saving, setSaving] = useState(false);
  const docNumber = useDocNumber('sales_receipt', open, editing ? docNo(editing.refNumber, editing.receiptNumber) : null);
  const dupConfirm = useDuplicateNumberConfirm();
  // Customer defaults (new receipts): tax item, non-taxable tax code, default ship-to.
  const custDefaults = useCustomerSalesDefaults(open ? customerId : null);
  useEffect(() => {
    if (!custDefaults || editing) return;
    // A new receipt never starts on a tax item that has been made inactive.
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

  // Reset form when modal opens; deposit-to defaults to Undeposited Funds (1050)
  // so receipts flow into the Make Deposits workflow.
  useEffect(() => {
    if (open && editing) {
      setCustomerId(editing.customerId ?? '');
      // The receipt keeps its job on the lines: the job every line shares is its Customer:Job.
      const lineJobs = editing.lines.map((l) => l.jobId ?? null);
      const sharedJob = lineJobs.length > 0 && lineJobs.every((j) => j && j === lineJobs[0]) ? lineJobs[0] : null;
      setHeaderJobId(sharedJob ?? '');
      setDate(editing.date.slice(0, 10));
      // The saved Payment Method entry, or the bare type of a receipt saved before the list was used.
      setPmValue(paymentMethodValue(editing));
      setDepositAccountId(editing.depositAccountId ?? '');
      setReference(editing.reference ?? '');
      setTaxRateId(editing.taxRateId ?? '');
      setClassId(editing.classId ?? '');
      setMemo(editing.memo ?? '');
      // The saved message shows even if it was made inactive since.
      setCustomerMessageId(editing.customerMessageId ?? '');
      setShip(shippingFromDoc(editing));
      setLines(
        editing.lines.map((l) => ({
          itemId: l.itemId ?? '',
          accountId: l.accountId ?? null,
          description: l.description ?? '',
          quantity: String(Number(l.quantity)),
          rate: String(Number(l.rate)),
          taxable: l.taxable,
          // Lines saved before codes have none: they show the standard code for `taxable`.
          salesTaxCodeId: l.salesTaxCodeId ?? '',
          // A line on another job than the rest keeps it (an edit re-saves every line).
          jobId: l.jobId && l.jobId !== sharedJob ? l.jobId : null,
          rateManual: true,
          // The site / bin / serials / lot the stock left from: an edit re-posts the receipt, and
          // a line sent without them went back to the default site with its serials dropped.
          inv: invFromLine(l),
        })),
      );
      return;
    }
    if (open) {
      setShip(shippingFromDoc(null));
      setCustomerId('');
      setHeaderJobId('');
      // My Preferences > General "Default date": today, or the last receipt date entered this session.
      setDate(smart.defaultDate());
      setPmValue('');
      setDepositAccountId(defaultDepositId);
      setReference('');
      setTaxRateId('');
      setClassId('');
      setMemo('');
      setCustomerMessageId('');
      setLines([{ ...EMPTY_LINE }]);
      // cmdbar: a command-bar prefill ("sold 2 widgets to Acme").
      if (prefill) {
        setCustomerId(prefill.customerId ?? '');
        if (prefill.date) setDate(prefill.date);
        if (prefill.memo) setMemo(prefill.memo);
        if (prefill.lines.length) {
          setLines(
            prefill.lines.map((l) => ({
              ...EMPTY_LINE,
              itemId: l.itemId ?? '',
              description: l.description ?? '',
              quantity: l.quantity ?? '1',
              rate: l.rate ?? '',
              // The item's Sales Tax Code unless the command said taxable / not (B9).
              ...filledLineTaxCode(
                l.itemId ? items.find((i) => i.id === l.itemId) : null,
                taxCodes,
                l.taxable,
              ),
              rateManual: !!l.rateFromUser,
            })),
          );
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing, prefill]);

  // Classes for the Class field (shown while class tracking is on), and the jobs of the
  // Customer:Job field (none when the jobs list cannot be read: customers only, as before).
  useEffect(() => {
    if (!open) return;
    let live = true;
    api
      .get<Array<{ id: string; name: string }>>('/api/classes')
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

  // QB "Recall the last transaction for a name" (My Preferences > General): a NEW receipt for
  // this customer starts from their last one — items, rates, class, tax item and memo. Lines the
  // user already typed are kept.
  const { recall } = smart;
  useEffect(() => {
    setRecallText('');
    recalledTaxRef.current = null;
    if (!open || editing || !customerId) return;
    let live = true;
    void recall(customerId).then((d) => {
      if (!live || !d) return;
      const h = d.header;
      if (h.classId) setClassId(h.classId);
      const recalledTax = activeTaxItemId(h.taxRateId, taxRates);
      if (recalledTax) {
        recalledTaxRef.current = recalledTax;
        setTaxRateId(recalledTax);
      }
      if (h.memo) {
        const m = h.memo;
        setMemo((prev) => prev || m);
      }
      if (d.lines.length > 0) {
        setLines((prev) =>
          prev.every((l) => !l.itemId && !l.description && !l.quantity && !l.rate)
            ? d.lines.map((l) => ({
                ...EMPTY_LINE,
                itemId: l.itemId ?? '',
                description: l.description ?? '',
                // Decimal, not a JS float: "9.5000" -> "9.5".
                quantity: recallQuantity(l.quantity),
                rate: recallNumber(l.rate),
                taxable: l.taxable ?? true,
                // QB recall keeps last time's rates: automatic pricing must not replace them.
                rateManual: true,
              }))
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

  // Quick Add: an item that is not on the Item List yet, set up without leaving the receipt.
  /** The line the new item is for (null = the first blank line). */
  const [itemAsk, setItemAsk] = useState<{ idx: number | null } | null>(null);
  function placeNewItem(created: QuickAddedItem) {
    onItemAdded?.(created);
    const ask = itemAsk;
    setItemAsk(null);
    const blank = lines.findIndex((l) => !l.itemId && !l.description && !l.quantity && !l.rate);
    const idx = ask && ask.idx !== null && lines[ask.idx] ? ask.idx : blank;
    if (idx >= 0) {
      handleItemSelect(idx, created.id, created);
      return;
    }
    setLines((prev) => [...prev, { ...EMPTY_LINE }]);
    handleItemSelect(lines.length, created.id, created); // the row just added (updates apply in order)
  }

  /** `known`: an item just added, which the form's list does not hold yet. */
  function handleItemSelect(idx: number, itemId: string, known?: Item) {
    // "Add a new item…" at the foot of the list: the line keeps what it had until the item exists.
    if (itemId === NEW_ITEM_OPTION) {
      setItemAsk({ idx });
      return;
    }
    const item = known ?? items.find((i) => i.id === itemId);
    // B9: the item's Sales Tax Code (else Tax / Non by its taxable flag).
    const code = item ? itemLineTaxCode(item, taxCodes) : null;
    setLines((prev) => {
      const next = [...prev];
      const changedItem = itemId !== next[idx].itemId;
      next[idx] = {
        ...next[idx],
        itemId,
        ...(changedItem ? { accountId: null } : {}),
        description: next[idx].description || item?.name || '',
        rate: item?.salesPrice ?? next[idx].rate,
        quantity: next[idx].quantity || '1',
        ...(code ?? {}),
        rateManual: false,
      };
      return next;
    });
    // A bundle becomes its parts, one line each (lib/bundleLines.ts): the receipt relieves stock
    // and cost per inventory line, and a bundle left as one line has none behind it.
    if (item && isBundle(item)) {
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
          ...itemLineTaxCode(items.find((i) => i.id === c.componentItemId) ?? { type: c.type, taxable: c.taxable }, taxCodes),
          rateManual: false,
        }),
        notify: toast,
      });
    }
  }

  // Advanced pricing: server-side price rules / price levels / customer prices per line.
  const quotes = usePriceQuotes(
    // The receipt's class too (the server prices class rules with it).
    { customerId: customerId || null, date, classId: classId || null },
    lines.map((l) => ({ itemId: l.itemId || null, quantity: l.quantity || '1' })),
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

  function addLine() {
    setLines((prev) => [...prev, { ...EMPTY_LINE }]);
  }

  // Advanced Inventory: sites/bins + scan-to-add.
  const adv = useAdvancedInventory(open);
  function addScannedItem(it: { id: string; name: string; salesPrice?: string | null }) {
    // B9: a scanned item's line starts on the item's Sales Tax Code, as when picked by hand.
    const code = itemLineTaxCode(items.find((i) => i.id === it.id), taxCodes);
    setLines((prev) => {
      const row: LineRow = { ...EMPTY_LINE, itemId: it.id, description: it.name, quantity: '1', rate: it.salesPrice ?? '', ...code };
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

  const currentTaxRate = taxRates.find((t) => t.id === taxRateId);
  // Editing with the same tax item: the rate it was charged at (what the server keeps).
  const selectedTaxRate =
    currentTaxRate && editing && editing.taxRateId === taxRateId && editing.taxRateValue
      ? { ...currentTaxRate, rate: editing.taxRateValue }
      : currentTaxRate;
  const { subtotal, tax, total } = computeTotals(lines, selectedTaxRate, items, taxCodes, customerTax);
  // QB's per-line "Tax" column (Sales Tax Code) only while sales tax is on (or the receipt has a tax item).
  const showTaxColumn = prefs.company.salesTaxEnabled || !!taxRateId;
  const lineGridCols = showTaxColumn
    ? 'grid-cols-[150px_1fr_60px_80px_72px_32px]'
    : 'grid-cols-[150px_1fr_60px_80px_32px]';
  const itemType =(id: string) => items.find((i) => i.id === id)?.type ?? null;

  function receiptPayload(validLines: LineRow[]) {
    return {
      ...shippingPayload(ship),
      customerId: customerId || null,
      date,
      // B7: the Payment Method list entry (its type is stored as the method) or a bare type.
      ...paymentMethodPayload(paymentMethod, paymentMethods),
      depositAccountId: depositAccountId || null,
      reference: reference || null,
      taxRateId: taxRateId || null,
      classId: classId || null,
      memo: memo || null,
      // B8: the Customer Message (null clears a saved one).
      customerMessageId: customerMessagePayload(customerMessageId),
      lines: validLines.map((l) => ({
        itemId: l.itemId || null,
        ...(l.accountId ? { accountId: l.accountId } : {}),
        description: l.description || null,
        // A Subtotal item has no quantity or price: the server works out its amount.
        ...(itemType(l.itemId) === 'subtotal' ? { quantity: '1', rate: '0' } : { quantity: l.quantity, rate: l.rate }),
        // B9: the line's Sales Tax Code (the server decides taxability from it).
        ...lineTaxPayload({ ...l, itemType: itemType(l.itemId) }, taxCodes, customerTax),
        // Job costing: the line's own job, else the receipt's Customer:Job (null: none).
        jobId: l.jobId || headerJobId || null,
        ...inventoryLinePayload(l.inv),
      })),
    };
  }

  async function handleSubmit() {
    if (!date) { toast('Please enter a receipt date.', 'danger'); return; }
    // Messages number the rows as the user sees them.
    const used = lines.map((l, row) => ({ l, row })).filter(({ l }) => l.itemId || l.description || l.quantity || l.rate);
    const validLines = used.map(({ l }) => l);
    if (validLines.length === 0) { toast('Add at least one line item.', 'danger'); return; }
    for (const { l, row } of used) {
      // A Subtotal item has no quantity or price (the server adds up the lines above it).
      if (itemType(l.itemId) === 'subtotal') continue;
      if (!l.quantity || parseFloat(l.quantity) <= 0) {
        toast(`Line ${row + 1}: quantity must be a positive number.`, 'danger'); return;
      }
      if (!l.rate.trim() || !Number.isFinite(parseFloat(l.rate))) {
        toast(`Line ${row + 1}: enter a rate (price each).`, 'danger'); return;
      }
      if (parseFloat(l.rate) < 0) {
        toast(`Line ${row + 1}: rate cannot be negative.`, 'danger'); return;
      }
    }
    // Class tracking "Warn me when a transaction has no class" (the receipt's class is the only one).
    if (!confirmClassAssigned(classId || null, prefs)) return;

    setSaving(true);
    try {
      const body = { ...receiptPayload(validLines), refNumber: docNumber.payload };
      const saved = await dupConfirm.run((allowDuplicateNumber) =>
        editing
          ? editing.reconciled?.isReconciled
            ? api.patch<SalesReceipt>(`/api/sales-receipts/${editing.id}`, {
                ...body,
                allowDuplicateNumber,
              })
            : saveWithReconciledCheck((allowReconciledEdit) =>
                api.patch<SalesReceipt>(`/api/sales-receipts/${editing.id}`, {
                  ...body,
                  allowDuplicateNumber,
                  ...(allowReconciledEdit ? { allowReconciledEdit } : {}),
                }),
              )
          : api.post<SalesReceipt>('/api/sales-receipts', { ...body, allowDuplicateNumber }),
      );
      if (saved === undefined || saved === null) return;
      if (!editing) smart.rememberDate(date);
      if (editing) {
        toast(`Sales Receipt #${docNo(saved.refNumber, saved.receiptNumber)} updated.`, 'success');
      } else {
        toast(`Sales Receipt #${docNo(saved.refNumber, saved.receiptNumber)} created.`, 'success');
      }
      onCreated();
      onClose();
      if (returnAfterSaveRef.current && returnTarget) {
        returnAfterSaveRef.current = false;
        router.push(returnTarget.href);
      }
    } catch (err: unknown) {
      toastError(err, 'Failed to create sales receipt.');
    } finally {
      setSaving(false);
    }
  }

  const isReconciled = Boolean(editing?.reconciled?.isReconciled);
  const reconciledDelta = isReconciled
    ? reconciledAllocationDelta(editing?.reconciled?.reconciledAmount, total)
    : null;
  const reconciledMismatch = Boolean(reconciledDelta?.mismatch);

  // Real-time non-blocking pre-save guardrails (duplicate sales receipt, date typos, negative total, expense account).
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
  const guardrailPayeeName = useMemo(
    () => customers.find((c) => c.id === customerId)?.displayName ?? (memo.trim() || null),
    [customers, customerId, memo],
  );
  const guardrails = useEntryGuardrails({
    kind: 'sales_receipt',
    date,
    amount: total.toFixed(2),
    customerId: customerId || null,
    payeeName: guardrailPayeeName,
    accountIds: guardrailAccountIds,
    excludeDocId: editing?.id ?? null,
    enabled: open && !isReconciled,
  });
  useEffect(() => {
    if (open) guardrails.resetDismissed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing?.id]);

  return (
    <Modal
      size="lg"
      open={open}
      onClose={onClose}
      title={editing ? `Edit Sales Receipt #${docNo(editing.refNumber, editing.receiptNumber)}` : 'New Sales Receipt'}
      footer={
        <>
          <MemorizeButton
            docType="sales_receipt"
            shortcut={open}
            defaultName={customers.find((c) => c.id === customerId)?.displayName}
            getTemplate={() => {
              const valid = lines.filter((l) => l.itemId || l.description || l.quantity || l.rate);
              if (valid.length === 0) return 'Add at least one line before memorizing.';
              const p = receiptPayload(valid);
              // Lot / serial picks are one-time: each memorized entry picks fresh stock.
              return {
                ...p,
                reference: null,
                lines: p.lines.map((l) => ({
                  itemId: l.itemId,
                  ...('accountId' in l && l.accountId ? { accountId: l.accountId } : {}),
                  description: l.description,
                  quantity: l.quantity,
                  rate: l.rate,
                  taxable: l.taxable,
                  salesTaxCodeId: l.salesTaxCodeId,
                  jobId: l.jobId,
                })),
              };
            }}
          />
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <SaveAndNewButton disabled={saving || reconciledMismatch} />
          <Button
            data-shortcut="save-close"
            onClick={() => {
              returnAfterSaveRef.current = false;
              void handleSubmit();
            }}
            loading={saving}
            disabled={reconciledMismatch}
            title={
              reconciledMismatch && editing?.reconciled
                ? `Total must match the reconciled amount (${formatCurrency(editing.reconciled.reconciledAmount)}).`
                : undefined
            }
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
            disabled={reconciledMismatch}
            title={
              reconciledMismatch && editing?.reconciled
                ? `Total must match the reconciled amount (${formatCurrency(editing.reconciled.reconciledAmount)}).`
                : undefined
            }
          />
        </>
      }
    >
      {!editing && prefill?.note && (
        <div className="mb-3">
          <PrefillNotice note={prefill.note} />
        </div>
      )}
      <div className="space-y-4" data-qb-tab-order="">
        {nav}
        {editing?.reconciled?.isReconciled ? (
          <ReconciledLockBanner
            kindLabel="Reconciled sales receipt"
            info={editing.reconciled}
            lockedFields="Sale date, deposit account, and total amount"
            allowedGuidance={
              <>
                You can recategorize items/lines as long as the total stays{' '}
                <strong>{formatCurrency(editing.reconciled.reconciledAmount)}</strong>.
              </>
            }
          />
        ) : editing ? (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            Saving changes re-posts this sale (and puts back / takes out any stock) so your books stay
            balanced. If it is already part of a bank deposit, its total and deposit account can&apos;t change.
          </div>
        ) : null}
        {/* Customer (optional) + date */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="sr-customer">Customer:Job (optional)</Label>
            {/* QuickBooks' Customer:Job: each customer, then its jobs as "Customer:Job" (values
                "job:<id>"). A job picked here is the job every line's income counts toward. */}
            <Select
              id="sr-customer"
              value={headerJobId && jobs.some((j) => j.id === headerJobId) ? `job:${headerJobId}` : customerId}
              onChange={(e) => {
                const v = e.target.value;
                const job = v.startsWith('job:') ? jobs.find((j) => `job:${j.id}` === v) : undefined;
                if (v.startsWith('job:') && !job?.customerId) return;
                const id = job?.customerId ?? v;
                // Lines' own jobs belong to the old customer: another customer drops them.
                if (id !== customerId) setLines((prev) => prev.map((l) => (l.jobId ? { ...l, jobId: null } : l)));
                setCustomerId(id);
                setHeaderJobId(job?.id ?? '');
              }}
              autoFocus
            >
              <option value="">Walk-in / no customer</option>
              {customers.map((c) => (
                <Fragment key={c.id}>
                  <option value={c.id}>{c.displayName}</option>
                  {jobs
                    .filter((j) => j.customerId === c.id)
                    .map((j) => (
                      <option key={j.id} value={`job:${j.id}`}>{`${c.displayName}:${j.name}`}</option>
                    ))}
                </Fragment>
              ))}
            </Select>
            {recallText && <p className="mt-1 text-xs text-electric" role="status">{recallText}</p>}
          </div>
          <div>
            <Label htmlFor="sr-date" required>Sale Date</Label>
            <DateInput
              id="sr-date"
              disabled={Boolean(editing?.reconciled?.isReconciled)}
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <DocNumberField id="sr-number" label="Sale No." value={docNumber.value} onChange={docNumber.setValue} />
        </div>

        {/* Payment method + reference */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            {/* QB Payment Method list entries ("Visa — Credit card"); Make Deposits groups by them. */}
            <PaymentMethodField id="sr-method" value={paymentMethod} onChange={setPmValue} entries={paymentMethods} />
          </div>
          <div>
            <Label htmlFor="sr-reference">Reference / Check #</Label>
            <Input
              id="sr-reference"
              placeholder="Optional"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
            />
          </div>
        </div>

        {/* Deposit to */}
        <div>
          <Label htmlFor="sr-deposit">Deposit To <Help term="undeposited-funds" /></Label>
          <Select
            id="sr-deposit"
            disabled={Boolean(editing?.reconciled?.isReconciled)}
            value={depositAccountId}
            onChange={(e) => setDepositAccountId(e.target.value)}
          >
            {!undepositedFunds && <option value="">Undeposited Funds (default)</option>}
            {depositAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} — {a.name}
              </option>
            ))}
          </Select>
          <p className="mt-1 text-xs text-navy/50">
            Defaults to Undeposited Funds so this receipt can be grouped into a bank deposit later.
          </p>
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
          {items.length === 0 && <NoItemsPrompt what="sales receipt" onSetUp={() => setItemAsk({ idx: null })} />}
          <ItemQuickAddModal
            open={itemAsk !== null}
            name=""
            firstItem={items.length === 0}
            salesTaxOn={prefs.company.salesTaxEnabled}
            onClose={() => setItemAsk(null)}
            onCreated={placeNewItem}
          />

          <div className="rounded-lg border border-slate-200 overflow-hidden" onKeyDown={grid.onKeyDown}>
            {/* Header row */}
            <div className={`grid ${lineGridCols} gap-2 bg-slate-50 px-3 py-2 text-xs font-semibold text-navy/60 border-b border-slate-200`}>
              <span>Item</span>
              <span>Description</span>
              <span>Qty</span>
              <span>Rate</span>
              {showTaxColumn && <span title="Sales tax code: taxable or non-taxable">Tax</span>}
              <span />
            </div>

            {lines.map((line, idx) => (
              <div
                key={idx}
                data-grid-row
                className={`grid ${lineGridCols} gap-2 items-start px-3 py-2 border-b border-slate-100 last:border-b-0`}
              >
                <Select
                  value={line.itemId}
                  onChange={(e) => handleItemSelect(idx, e.target.value)}
                  aria-label="Item"
                >
                  <option value="">No item</option>
                  {items.map((i) => (
                    <option key={i.id} value={i.id}>{i.name}</option>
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
                    row={{ ...line, itemType: itemType(line.itemId) }}
                    codes={taxCodes}
                    customer={customerTax}
                    label={`Line ${idx + 1} sales tax code`}
                    onChange={(p) => updateLine(idx, p)}
                  />
                )}
                <button
                  type="button"
                  onClick={() => removeLine(idx)}
                  disabled={lines.length === 1}
                  className="text-navy/30 hover:text-red-500 disabled:opacity-20 transition-colors flex items-center justify-center"
                  aria-label="Remove line"
                >
                  <MinusCircle className="h-4 w-4" />
                </button>
                <InventoryLineFields
                  className="col-span-full"
                  adv={adv}
                  item={items.find((i) => i.id === line.itemId)}
                  quantity={line.quantity}
                  direction="out"
                  value={line.inv}
                  onChange={(inv) => updateLine(idx, { inv })}
                />
              </div>
            ))}
          </div>
        </div>

        {/* QB "Customer Message" under the lines: printed on the sales receipt. */}
        <CustomerMessageField
          id="sr-message"
          value={customerMessageId}
          onChange={setCustomerMessageId}
          messages={customerMessages}
        />

        {/* Tax rate + memo */}
        <div className="grid grid-cols-2 gap-3">
          {/* Hidden while "Charge sales tax" is off (QB removes tax from forms); an old document keeps its tax. */}
          {(prefs.company.salesTaxEnabled || taxRateId) ? (<div>
            <Label htmlFor="sr-tax">Sales Tax</Label>
            <Select id="sr-tax" value={taxRateId} onChange={(e) => setTaxRateId(e.target.value)}>
              <option value="">No tax</option>
              {/* Active items, plus the receipt's own item if it has been made inactive since. */}
              {taxItemChoices(taxRates, taxRateId).map((t) => (
                <option key={t.id} value={t.id}>
                  {taxItemLabel(t)}
                </option>
              ))}
            </Select>
          </div>) : <div />}
          <div>
            <Label htmlFor="sr-memo">Memo</Label>
            <Input
              id="sr-memo"
              placeholder="Optional"
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
            />
          </div>
          {/* Class fields are hidden while "Use class tracking" is off (QB); a saved class still shows. */}
          {(prefs.company.classTrackingEnabled || classId) && (
            <div>
              <Label htmlFor="sr-class">Class (optional)</Label>
              <Select id="sr-class" value={classId} onChange={(e) => setClassId(e.target.value)}>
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

        <ShippingSection value={ship} onChange={setShip} shipTos={custDefaults?.shipTos} idPrefix="sr-ship" />
        {dupConfirm.dialog}

        {!isReconciled && (
          <EntryGuardrailsBanner
            warnings={guardrails.warnings}
            onDismiss={guardrails.dismiss}
            onInspectEntry={(id) => setInspectEntryId(id)}
          />
        )}

        {/* Live totals */}
        <div className="rounded-lg bg-navy/5 px-4 py-3 space-y-1">
          <div className="flex items-center justify-between text-sm text-navy/70">
            <span>Subtotal</span>
            <span className="tabular-nums">{formatCurrency(subtotal.toFixed(2))}</span>
          </div>
          <div className="flex items-center justify-between text-sm text-navy/70">
            <span>Tax</span>
            <span className="tabular-nums">{formatCurrency(tax.toFixed(2))}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-navy/70">Total Received</span>
            <span className="text-lg font-bold text-navy tabular-nums">
              {formatCurrency(total.toFixed(2))}
            </span>
          </div>
          {isReconciled && editing?.reconciled && (
            <div className="pt-1 flex justify-end">
              <ReconciledAllocationBadge
                reconciledAmount={editing.reconciled.reconciledAmount}
                currentTotal={total}
              />
            </div>
          )}
        </div>
      </div>
      <AttachmentPanel className="mt-4" entityType="sales_receipt" entityId={editing?.id} />
      <EntryDetailModal entryId={inspectEntryId} back="/sales-receipts" onClose={() => setInspectEntryId(null)} />
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function SalesReceiptsPage() {
  // useNewParam / useFocusId read the URL (useSearchParams), which needs a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <SalesReceiptsPageContent />
    </Suspense>
  );
}

function SalesReceiptsPageContent() {
  const [receipts, setReceipts] = useState<SalesReceipt[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [taxRates, setTaxRates] = useState<TaxRate[]>([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  // B7: Payment Method list entries, so the Method column names the entry ("Visa").
  const paymentMethodEntries = usePaymentMethods(true);
  // cmdbar: the command bar opens a NEW sales receipt filled in for the user to save.
  const [prefill, setPrefill] = useState<FormPrefill | null>(null);
  usePrefill('sales_receipt', (p) => {
    setEditTarget(null);
    setPrefill(p);
    setShowNew(true);
  });

  // Void state
  const [voidTarget, setVoidTarget] = useState<SalesReceipt | null>(null);
  const [editTarget, setEditTarget] = useState<SalesReceiptDetail | null>(null);
  const [loadingEditId, setLoadingEditId] = useState<string | null>(null);
  /** Remounts the form: Revert / Clear, and moving to another receipt (Previous / Next). */
  const [formKey, setFormKey] = useState(0);

  // QuickZoom from a report line (/reports/open → ?open=<id>): open that sales receipt.
  useOpenParam((id) => void openEdit({ id } as SalesReceipt), !loading);

  async function openEdit(r: SalesReceipt) {
    setLoadingEditId(r.id);
    try {
      setEditTarget(await api.get<SalesReceiptDetail>(`/api/sales-receipts/${r.id}`));
    } catch (err: unknown) {
      toastError(err, 'Could not open the sales receipt.');
    } finally {
      setLoadingEditId(null);
    }
  }
  const [voiding, setVoiding] = useState(false);
  const nav = useAdjacentTransactions(receipts, editTarget?.id ?? null, (r) => r.date, (r) => r.receiptNumber);
  async function goTo(r: SalesReceipt) {
    await openEdit(r);
    setShowNew(false);
    setPrefill(null);
    setFormKey((k) => k + 1);
  }

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const [receiptList, custList, itemRes, acctList, taxList] = await Promise.all([
        api.get<SalesReceipt[]>('/api/sales-receipts'),
        api.get<Customer[]>('/api/customers'),
        api.get<{ items: Item[] }>('/api/items'),
        api.get<Account[]>('/api/accounts'),
        // Inactive items too: an edited receipt still shows (and taxes at) its saved item.
        api.get<TaxRate[]>('/api/tax-rates?includeInactive=true'),
      ]);
      setReceipts(receiptList);
      setCustomers(custList);
      setItems(itemRes.items ?? []);
      setAccounts(acctList);
      setTaxRates(taxList);
    } catch (err: unknown) {
      toastError(err, 'Failed to load sales receipts.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // The command bar's "Record a sale" and the keyboard shortcuts land here with ?new=1 (a new
  // sales receipt); drill-downs (Inventory Center, the transaction log) with ?focus=<id>.
  useNewParam(() => {
    setEditTarget(null);
    setPrefill(null);
    setShowNew(true);
  });
  const [focusedId, setFocusedId] = useState<string | null>(null);
  useFocusId(true, (id) => {
    setFocusedId(id);
    void openEdit({ id } as SalesReceipt);
  });

  async function handleVoid() {
    if (!voidTarget) return;
    setVoiding(true);
    try {
      await api.del(`/api/sales-receipts/${voidTarget.id}`);
      toast(`Sales Receipt #${docNo(voidTarget.refNumber, voidTarget.receiptNumber)} voided.`, 'success');
      setVoidTarget(null);
      fetchData();
    } catch (err: unknown) {
      toastError(err, 'Failed to void sales receipt.');
    } finally {
      setVoiding(false);
    }
  }

  const activeReceipts = receipts.filter((r) => r.status !== 'void');

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Sales Receipts"
        icon={Receipt}
        action={
          <Button onClick={() => setShowNew(true)}>
            <Plus className="h-4 w-4" /> New Sales Receipt
          </Button>
        }
      />

      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-20 text-navy/40">
            <Spinner className="h-6 w-6" />
          </div>
        ) : receipts.length === 0 ? (
          <EmptyState
            icon={Receipt}
            title="No sales receipts yet"
            message="Use a sales receipt when a customer pays at the time of sale. If they will pay later, create an invoice instead."
            action={
              <Button onClick={() => setShowNew(true)}>
                <Plus className="h-4 w-4" /> New Sales Receipt
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <Tr>
                <Th>Receipt #</Th>
                <Th>Customer</Th>
                <Th>Date</Th>
                <Th>Method</Th>
                <Th numeric>Tax</Th>
                <Th numeric>Total</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </Tr>
            </thead>
            <tbody>
              {receipts.map((r) => (
                <Tr
                  key={r.id}
                  id={`sales-receipt-row-${r.id}`}
                  data-source-ref={`salesreceipt:${r.id}`}
                  data-row-open={r.status !== 'void' ? '' : undefined}
                  onDoubleClick={() => {
                    if (r.status !== 'void') void openEdit(r);
                  }}
                  className={`${r.status !== 'void' ? 'cursor-pointer' : ''}${r.id === focusedId ? ' bg-electric/10' : ''}`.trim() || undefined}
                >
                  <Td className="font-semibold text-navy">#{docNo(r.refNumber, r.receiptNumber)}</Td>
                  <Td>{r.customerName ?? 'Walk-in'}</Td>
                  <Td className="text-navy/70">{formatDate(r.date)}</Td>
                  <Td className="text-navy/70">{paymentMethodDisplay(r, paymentMethodEntries)}</Td>
                  <Td numeric>{formatCurrency(r.taxAmount)}</Td>
                  <Td numeric className="font-medium">{formatCurrency(r.total)}</Td>
                  <Td>
                    <Badge tone={r.status === 'void' ? 'void' : 'paid'}>
                      {r.status === 'void' ? 'Void' : 'Paid'}
                    </Badge>
                  </Td>
                  <Td className="text-right">
                    {r.status !== 'void' && <FormSendButtons kind="sales_receipt" id={r.id} />}
                    {r.status !== 'void' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        title="Edit sales receipt"
                        aria-label="Edit sales receipt"
                        loading={loadingEditId === r.id}
                        onClick={() => openEdit(r)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    {r.status !== 'void' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setVoidTarget(r)}
                        className="text-red-500 hover:bg-red-50"
                        title="Void sales receipt"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Void
                      </Button>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Summary footer */}
      {receipts.length > 0 && !loading && (
        <div className="mt-4 flex gap-6 text-sm text-navy/50">
          <span>
            {receipts.length} receipt{receipts.length !== 1 ? 's' : ''}
          </span>
          <span>
            Total sales:{' '}
            <span className="font-semibold text-navy/70">
              {formatCurrency(
                activeReceipts.reduce((s, r) => s + Number(r.total), 0).toFixed(2),
              )}
            </span>
          </span>
        </div>
      )}

      <NewReceiptModal
        key={formKey}
        open={showNew || !!editTarget}
        editing={editTarget}
        nav={
          <TransactionNav
            sourceRef={editTarget ? `salesreceipt:${editTarget.id}` : null}
            onPrevious={nav.prev ? () => void goTo(nav.prev!) : null}
            onNext={nav.next ? () => void goTo(nav.next!) : null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`${formKey}:${editTarget?.id ?? 'new'}`}
          />
        }
        onClose={() => {
          setShowNew(false);
          setEditTarget(null);
          setPrefill(null);
        }}
        prefill={editTarget ? null : prefill}
        customers={customers}
        items={items}
        onItemAdded={(it) => setItems((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]))}
        accounts={accounts}
        taxRates={taxRates}
        onCreated={fetchData}
      />

      <ConfirmDialog
        open={!!voidTarget}
        title="Void Sales Receipt"
        message={
          <>
            Are you sure you want to void <strong>Sales Receipt #{docNo(voidTarget?.refNumber, voidTarget?.receiptNumber)}</strong>?
            This will reverse the income and payment posting, restore any inventory sold, and cannot
            be undone.
          </>
        }
        confirmLabel="Void Receipt"
        tone="danger"
        loading={voiding}
        onConfirm={handleVoid}
        onClose={() => setVoidTarget(null)}
      />
    </main>
  );
}
