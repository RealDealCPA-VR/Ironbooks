'use client';

import { Suspense, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { FileCheck, Plus, ArrowRight, Printer, PackageCheck, Pencil, CheckSquare } from 'lucide-react';
import Link from 'next/link';
import {
  Button,
  Card,
  ConfirmDialog,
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
  toast,
} from '@/components/ui';
import { api } from '@/lib/client';
import { useFocusId, useNewParam } from '@/lib/useFocusParam';
import { todayISO } from '@/lib/dates';
import { recallNote, useSmartDefaults } from '@/lib/useSmartDefaults';
import { salesRowsFromRecall } from '@/lib/smartDefaults';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/format';
import { previewSalesTotals } from '@/lib/salesLineMath';
import {
  PricedLinesEditor,
  emptyPricedLine,
  type PricedLineItem,
  type PricedLineValue,
} from '@/components/PricedLinesEditor';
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
import { TransactionNav, useAdjacentTransactions } from '@/components/TransactionNav';
import AttachmentPanel from '@/components/AttachmentPanel'; // J9 Doc Center
import MemorizeButton from '@/components/MemorizeButton';
import { VoidDeleteButtons, useCanVoidDelete, useVoidDelete } from '@/components/sales/VoidDeleteButtons';
// salesar (B8 / B9): Customer Message picker and the per-line Sales Tax Code column.
import { CustomerMessageField, customerTaxStatus, useCustomerMessages, useSalesTaxCodes } from '@/components/sales/FormLists';
import {
  activeTaxItemId,
  customerMessagePayload,
  lineTaxPayload,
  taxItemChoices,
  taxItemLabel,
  withShownTaxable,
} from '@/lib/salesFormListsClient';
import { usePreferences } from '@/lib/usePreferences';
import { SaveAndNewButton } from '@/components/FormShortcuts';
import NameField from '@/components/NameField';
import LoadFailed from '@/components/LoadFailed';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Customer {
  id: string;
  displayName: string;
}

interface SalesOrder {
  id: string;
  orderNumber: number;
  /** The number the user typed / sees (e.g. "SO-1001"). */
  refNumber?: string | null;
  customerId: string;
  date: string;
  total: string;
  taxRateId?: string | null;
  taxAmount?: string;
  status: string;
  convertedInvoiceId: string | null;
  memo?: string | null;
  shipDate?: string | null;
  shipVia?: string | null;
  fob?: string | null;
  trackingNumber?: string | null;
  poNumber?: string | null;
  shipTo?: Record<string, string> | null;
  toBePrinted?: boolean;
  toBeEmailed?: boolean;
  /** Customer Message list entry printed at the foot of the order. */
  customerMessageId?: string | null;
}

interface SalesOrderLine {
  id: string;
  itemId?: string | null;
  description: string | null;
  quantity: string;
  rate: string;
  amount: string;
  quantityInvoiced: string;
  taxable?: boolean;
  /** The line's Sales Tax Code (null on lines saved before codes: shown by `taxable`). */
  salesTaxCodeId?: string | null;
}

interface TaxRate {
  id: string;
  name: string;
  rate: string;
  /** false = made inactive (offered only on an order that already has it). */
  isActive?: boolean | null;
}

interface SalesOrderDetail extends SalesOrder {
  lines: SalesOrderLine[];
}


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type StatusTone = 'info' | 'success' | 'neutral' | 'warning' | 'danger';

function statusTone(status: string): StatusTone {
  if (status === 'open') return 'info';
  if (status === 'partial') return 'warning';
  if (status === 'closed') return 'success';
  if (status === 'void') return 'danger';
  return 'warning';
}

function statusLabel(status: string, convertedInvoiceId?: string | null): string {
  if (status === 'open') return 'Open';
  if (status === 'partial') return 'Partially Invoiced';
  // Closed with no closing invoice = closed by hand (Close), whatever was left was cancelled.
  if (status === 'closed') return convertedInvoiceId ? 'Invoiced' : 'Closed';
  if (status === 'void') return 'VOID';
  return status;
}

/** Same item-type math as the service: discount items subtract, subtotal items add nothing. */
function computeTotal(lines: PricedLineValue[], items: PricedLineItem[], taxRate = 0): number {
  const t = previewSalesTotals(
    lines.map((l) => ({ ...l, itemType: items.find((i) => i.id === l.itemId)?.type ?? null })),
    taxRate,
  );
  return t.total;
}

// ---------------------------------------------------------------------------
// New Sales Order Modal
// ---------------------------------------------------------------------------

interface NewOrderModalProps {
  open: boolean;
  /** wave2 sales (C1): the order being edited (null = new). */
  editing?: SalesOrderDetail | null;
  /** Customer prefilled when launched from Customer Center (?new=1&customerId=...). */
  initialCustomerId?: string;
  /** QB's Previous / Next / Revert / Journal toolbar (components/TransactionNav.tsx). */
  nav?: React.ReactNode;
  onClose: () => void;
  customers: Customer[];
  onCustomerAdded: (customer: Customer) => void;
  items: PricedLineItem[];
  /** Quick Add put a new item on the Item List. */
  onItemAdded: (item: PricedLineItem) => void;
  taxRates: TaxRate[];
  onCreated: () => void;
  /** salesar: the saved order's Void / Delete buttons (Ctrl+D), drawn in the footer. */
  footerExtra?: React.ReactNode;
}

type EditableLine = PricedLineValue & { id?: string; invoiced?: number };

function NewOrderModal({ open, editing, initialCustomerId = '', onClose, customers, onCustomerAdded, items, onItemAdded, taxRates, onCreated, nav = null, footerExtra = null }: NewOrderModalProps) {
  const [customerId, setCustomerId] = useState('');
  const [taxRateId, setTaxRateId] = useState('');
  const docNumber = useDocNumber('sales_order', open, editing ? docNo(editing.refNumber, editing.orderNumber) : null);
  const dupConfirm = useDuplicateNumberConfirm();
  // Customer defaults (new orders): tax item, non-taxable tax code, default ship-to.
  const custDefaults = useCustomerSalesDefaults(open ? customerId : null);
  /** Tax item recalled from the last order — wins over the customer's default tax item. */
  const recalledTaxRef = useRef<string | null>(null);
  useEffect(() => {
    if (!custDefaults || editing) return;
    // A new order never starts on a tax item that has been made inactive.
    setTaxRateId(
      custDefaults.taxable
        ? (activeTaxItemId(recalledTaxRef.current, taxRates) ?? activeTaxItemId(custDefaults.taxRateId, taxRates) ?? '')
        : '',
    );
    const st = defaultShipToState(custDefaults);
    if (st) setShip((prev) => ({ ...prev, shipTo: st }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [custDefaults]);
  const [date, setDate] = useState(() => todayISO());
  const [memo, setMemo] = useState('');
  const [lines, setLines] = useState<EditableLine[]>([emptyPricedLine()]);
  const [ship, setShip] = useState<ShippingState>(EMPTY_SHIPPING);
  const [saving, setSaving] = useState(false);
  // salesar: Customer Message (B8) and the per-line Sales Tax Code column (B9).
  const [customerMessageId, setCustomerMessageId] = useState('');
  const customerMessages = useCustomerMessages(open);
  const taxCodes = useSalesTaxCodes(open);
  const customerTax = customerTaxStatus(custDefaults);
  const salesTaxOn = usePreferences().company.salesTaxEnabled;
  const itemType = (id: string) => items.find((i) => i.id === id)?.type ?? null;
  // Smart defaults (lib/useSmartDefaults.ts): default date + recall the customer's last order.
  const smart = useSmartDefaults('sales_order');
  const [recallText, setRecallText] = useState('');

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setCustomerId(editing.customerId);
      setDate(editing.date.slice(0, 10));
      setMemo(editing.memo ?? '');
      setShip(shippingFromDoc(editing));
      setTaxRateId(editing.taxRateId ?? '');
      // The saved message shows even if it was made inactive since.
      setCustomerMessageId(editing.customerMessageId ?? '');
      setLines(
        editing.lines.map((l) => ({
          id: l.id,
          invoiced: Number(l.quantityInvoiced ?? 0),
          itemId: l.itemId ?? '',
          description: l.description ?? '',
          quantity: String(Number(l.quantity)),
          rate: String(Number(l.rate)),
          taxable: l.taxable !== false,
          // Lines saved before codes have none: they show the standard code for `taxable`.
          salesTaxCodeId: l.salesTaxCodeId ?? '',
          rateManual: true,
        })),
      );
    } else {
      setCustomerId(initialCustomerId);
      // My Preferences > General "Default date": today, or the last order date entered this session.
      setDate(smart.defaultDate());
      setMemo('');
      setShip(shippingFromDoc(null));
      setTaxRateId('');
      setCustomerMessageId('');
      setLines([emptyPricedLine()]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing, initialCustomerId]);

  // QB "Recall the last transaction for a name" (My Preferences > General): a NEW order for this
  // customer starts from their last one — items, rates, tax item and memo. Typed lines are kept.
  const { recall } = smart;
  useEffect(() => {
    setRecallText('');
    recalledTaxRef.current = null;
    if (!open || editing || !customerId) return;
    let live = true;
    void recall(customerId).then((d) => {
      if (!live || !d) return;
      const recalledTax = activeTaxItemId(d.header.taxRateId, taxRates);
      if (recalledTax) {
        recalledTaxRef.current = recalledTax;
        setTaxRateId(recalledTax);
      }
      const m = d.header.memo;
      if (m) setMemo((prev) => prev || m);
      if (d.lines.length > 0) {
        setLines((prev) =>
          prev.every((l) => !l.itemId && !l.description && !l.rate)
            ? salesRowsFromRecall(d.lines)
            : prev,
        );
      }
      setRecallText(recallNote(d));
    });
    return () => {
      live = false;
    };
  }, [open, editing, customerId, recall]);

  const selectedRate = taxRates.find((t) => t.id === taxRateId);
  // Each line is taxed as its Sales Tax Code says (a non-taxable customer: nothing is taxed).
  const liveTotal = computeTotal(
    withShownTaxable(lines.map((l) => ({ ...l, itemType: itemType(l.itemId) })), taxCodes, customerTax),
    items,
    selectedRate ? parseFloat(selectedRate.rate) || 0 : 0,
  );

  /** Memorize (Ctrl+M): the body the form would POST, without the number (each entry gets the next). */
  function orderTemplate(): Record<string, unknown> | string {
    if (!customerId) return 'Pick a customer before memorizing.';
    const validLines = lines.filter((l) => l.itemId || l.description || l.rate);
    if (validLines.length === 0) return 'Add at least one line before memorizing.';
    const { trackingNumber: _t, ...shipping } = shippingPayload(ship) as Record<string, unknown>;
    return {
      customerId,
      date,
      memo: memo || undefined,
      taxRateId: taxRateId || null,
      customerMessageId: customerMessagePayload(customerMessageId),
      ...shipping,
      lines: validLines.map((l) => ({
        itemId: l.itemId || null,
        description: l.description || null,
        quantity: l.quantity,
        rate: l.rate === '' ? null : l.rate,
        ...lineTaxPayload({ ...l, taxable: l.taxable !== false, itemType: itemType(l.itemId) }, taxCodes, customerTax),
      })),
    };
  }

  async function handleSubmit() {
    if (!customerId) { toast('Please select a customer.', 'danger'); return; }
    if (!date) { toast('Please enter an order date.', 'danger'); return; }
    const validLines = lines.filter((l) => l.itemId || l.description || l.rate);
    if (validLines.length === 0) { toast('Add at least one line item.', 'danger'); return; }
    for (let i = 0; i < validLines.length; i++) {
      const l = validLines[i];
      if (!l.quantity || parseFloat(l.quantity) <= 0) {
        toast(`Line ${i + 1}: quantity must be a positive number.`, 'danger'); return;
      }
      if ((l.rate === '' && !l.itemId) || parseFloat(l.rate) < 0) {
        toast(`Line ${i + 1}: enter a rate (it cannot be negative).`, 'danger'); return;
      }
    }

    setSaving(true);
    try {
      const body = {
        customerId,
        refNumber: docNumber.payload,
        date,
        memo: memo || undefined,
        taxRateId: taxRateId || null,
        // null clears a saved message.
        customerMessageId: customerMessagePayload(customerMessageId),
        ...shippingPayload(ship),
        lines: validLines.map((l) => ({
          ...(l.id ? { id: l.id } : {}),
          itemId: l.itemId || null,
          description: l.description || null,
          quantity: l.quantity,
          // Blank rate on an item line: the server prices it (advanced pricing).
          rate: l.rate === '' ? null : l.rate,
          // The line's Sales Tax Code (the server decides taxability from it).
          ...lineTaxPayload({ ...l, taxable: l.taxable !== false, itemType: itemType(l.itemId) }, taxCodes, customerTax),
        })),
      };
      const saved = await dupConfirm.run((allowDuplicateNumber) =>
        editing
          ? api.patch<SalesOrder>(`/api/sales-orders/${editing.id}`, { ...body, allowDuplicateNumber })
          : api.post<SalesOrder>('/api/sales-orders', { ...body, allowDuplicateNumber }),
      );
      if (saved === undefined) return;
      if (!editing) smart.rememberDate(date);
      if (editing) {
        toast(`Sales Order #${docNo(saved.refNumber, saved.orderNumber)} updated.`, 'success');
      } else {
        toast(`Sales Order #${docNo(saved.refNumber, saved.orderNumber)} created.`, 'success');
      }
      onCreated();
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create sales order.';
      toast(msg, 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? `Edit Sales Order #${docNo(editing.refNumber, editing.orderNumber)}` : 'New Sales Order'}
      size="xl"
      footer={
        <>
          <MemorizeButton
            docType="sales_order"
            shortcut={open}
            defaultName={customers.find((c) => c.id === customerId)?.displayName}
            getTemplate={orderTemplate}
          />
          {footerExtra}
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <SaveAndNewButton disabled={saving} />
          <Button onClick={handleSubmit} loading={saving}>
            Save &amp; Close
          </Button>
        </>
      }
    >
      <div className="space-y-4" data-qb-tab-order="">
        {nav}
        {/* Customer */}
        <div>
          <Label htmlFor="so-customer">Customer *</Label>
          <NameField
            id="so-customer"
            nameType="customer"
            value={customerId}
            choices={customers.map((c) => ({ id: c.id, label: c.displayName }))}
            placeholder="Select a customer…"
            autoFocus
            onChange={setCustomerId}
            onAdded={(created) => {
              onCustomerAdded({ id: created.id, displayName: created.label });
              return created.id;
            }}
          />
          {recallText && <p className="mt-1 text-xs text-electric" role="status">{recallText}</p>}
        </div>

        {/* S.O. No. + Date */}
        <div className="grid grid-cols-2 gap-3">
          <DocNumberField id="so-number" label="S.O. No." value={docNumber.value} onChange={docNumber.setValue} />
          <div>
            <Label htmlFor="so-date">Order Date *</Label>
            <Input
              id="so-date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
        </div>

        {/* Sales tax (QB: Tax item; carried to the invoice) */}
        <div>
          <Label htmlFor="so-taxrate">Sales Tax</Label>
          <Select id="so-taxrate" value={taxRateId} onChange={(e) => setTaxRateId(e.target.value)}>
            <option value="">No tax</option>
            {/* Active items, plus the order's own item if it has been made inactive since. */}
            {taxItemChoices(taxRates, taxRateId).map((t) => (
              <option key={t.id} value={t.id}>
                {taxItemLabel(t)}
              </option>
            ))}
          </Select>
        </div>

        {/* Memo */}
        <div>
          <Label htmlFor="so-memo">Memo</Label>
          <Input
            id="so-memo"
            placeholder="Optional note…"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
          />
        </div>

        <ShippingSection value={ship} onChange={setShip} shipTos={custDefaults?.shipTos} idPrefix="so-ship" />
        {dupConfirm.dialog}

        {/* Line items (item pick -> server-side pricing) */}
        <div>
          <Label className="mb-2">Line Items</Label>
          {editing && editing.status === 'partial' && (
            <p className="mb-2 text-xs text-amber-700">
              Some lines are already invoiced. Keep those lines, and don&apos;t lower their quantity below what
              has been invoiced.
            </p>
          )}
          <PricedLinesEditor
            items={items}
            onItemAdded={onItemAdded}
            salesTaxOn={salesTaxOn}
            formName="sales order"
            lines={lines}
            onChange={setLines}
            header={{ customerId: customerId || null, date }}
            // QB's per-line "Tax" column (Sales Tax Code) only while sales tax is on (or the order has a tax item).
            showTaxable={salesTaxOn || !!taxRateId}
            taxCodes={taxCodes}
            customerTax={customerTax}
          />
        </div>

        {/* QB "Customer Message" under the lines: printed on the sales order. */}
        <CustomerMessageField
          id="so-message"
          value={customerMessageId}
          onChange={setCustomerMessageId}
          messages={customerMessages}
        />

        {/* Live total */}
        <div className="flex items-center justify-between rounded-lg bg-navy/5 px-4 py-3">
          <span className="text-sm font-semibold text-navy/70">Estimated Total</span>
          <span className="text-lg font-bold text-navy tabular-nums">
            {formatCurrency(liveTotal.toFixed(2))}
          </span>
        </div>
      </div>
      <AttachmentPanel className="mt-4" entityType="sales_order" entityId={editing?.id} />
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Invoice modal — per-line quantities with backorder tracking
// ---------------------------------------------------------------------------

interface InvoiceModalProps {
  open: boolean;
  order: SalesOrder | null;
  onClose: () => void;
  onInvoiced: () => void;
}

/** ordered - invoiced, never below 0 (display-side decimal-safe enough at 4dp). */
function remainingOf(line: SalesOrderLine): number {
  const rem = (parseFloat(line.quantity) || 0) - (parseFloat(line.quantityInvoiced) || 0);
  return Math.max(0, Math.round(rem * 10000) / 10000);
}

function fmtQty(n: number): string {
  return String(Math.round(n * 10000) / 10000);
}

function InvoiceModal({ open, order, onClose, onInvoiced }: InvoiceModalProps) {
  const [detail, setDetail] = useState<SalesOrderDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [qtyNow, setQtyNow] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const creditLimit = useCreditLimitConfirm();

  useEffect(() => {
    if (!open || !order) {
      setDetail(null);
      setQtyNow({});
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    api
      .get<SalesOrderDetail>(`/api/sales-orders/${order.id}`)
      .then((d) => {
        if (cancelled) return;
        setDetail(d);
        // Default: invoice the full remaining quantity of every line.
        setQtyNow(
          Object.fromEntries(d.lines.map((l) => [l.id, fmtQty(remainingOf(l))])),
        );
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          toast(err instanceof Error ? err.message : 'Failed to load sales order.', 'danger');
          onClose();
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, order?.id]);

  const lines = detail?.lines ?? [];
  const invoiceNowTotal = lines.reduce(
    (sum, l) => sum + (parseFloat(qtyNow[l.id]) || 0) * (parseFloat(l.rate) || 0),
    0,
  );
  const anyQty = lines.some((l) => (parseFloat(qtyNow[l.id]) || 0) > 0);

  async function handleSubmit() {
    if (!order || !detail) return;

    const plan: Array<{ lineId: string; quantity: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const qty = parseFloat(qtyNow[l.id]) || 0;
      if (qty < 0) {
        toast(`Line ${i + 1}: quantity cannot be negative.`, 'danger');
        return;
      }
      const remaining = remainingOf(l);
      if (qty > remaining) {
        toast(`Line ${i + 1}: only ${fmtQty(remaining)} remaining (backordered).`, 'danger');
        return;
      }
      if (qty > 0) plan.push({ lineId: l.id, quantity: qtyNow[l.id] });
    }
    if (plan.length === 0) {
      toast('Enter a quantity to invoice on at least one line.', 'danger');
      return;
    }

    setSaving(true);
    try {
      const done = await creditLimit.run((override) =>
        api.post(`/api/sales-orders/${order.id}`, { action: 'convert', lines: plan, overrideCreditLimit: override }),
      );
      if (done === undefined) return;
      const fully = lines.every(
        (l) => (parseFloat(qtyNow[l.id]) || 0) >= remainingOf(l),
      );
      toast(
        fully
          ? `Sales Order #${docNo(order.refNumber, order.orderNumber)} fully invoiced.`
          : `Sales Order #${docNo(order.refNumber, order.orderNumber)} partially invoiced — remainder on backorder.`,
        'success',
      );
      onInvoiced();
      onClose();
    } catch (err: unknown) {
      toast(err instanceof Error ? err.message : 'Failed to create invoice.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Create Invoice — Sales Order #${docNo(order?.refNumber, order?.orderNumber ?? '')}`}
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={handleSubmit} loading={saving} disabled={loadingDetail || !anyQty}>
            <ArrowRight className="h-4 w-4" /> Create Invoice
          </Button>
        </>
      }
    >
      {loadingDetail ? (
        <div className="flex items-center justify-center py-12 text-navy/40">
          <Spinner className="h-6 w-6" />
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-navy/70">
            Set the quantity to invoice now for each line. Anything left over stays on the
            sales order as a <strong>backorder</strong> and can be invoiced later.
          </p>

          <div className="rounded-lg border border-slate-200 overflow-hidden">
            <Table>
              <thead>
                <Tr>
                  <Th>Description</Th>
                  <Th numeric>Ordered</Th>
                  <Th numeric>Invoiced</Th>
                  <Th numeric>Invoice Now</Th>
                  <Th numeric>Backordered</Th>
                </Tr>
              </thead>
              <tbody>
                {lines.map((l) => {
                  const remaining = remainingOf(l);
                  const now = parseFloat(qtyNow[l.id]) || 0;
                  const backordered = Math.max(0, Math.round((remaining - now) * 10000) / 10000);
                  return (
                    <Tr key={l.id}>
                      <Td className="text-navy">{l.description || '—'}</Td>
                      <Td numeric>{fmtQty(parseFloat(l.quantity) || 0)}</Td>
                      <Td numeric className="text-navy/60">
                        {fmtQty(parseFloat(l.quantityInvoiced) || 0)}
                      </Td>
                      <Td numeric>
                        <Input
                          type="number"
                          min="0"
                          max={remaining}
                          step="any"
                          value={qtyNow[l.id] ?? ''}
                          disabled={remaining <= 0}
                          onChange={(e) =>
                            setQtyNow((prev) => ({ ...prev, [l.id]: e.target.value }))
                          }
                          className="w-24 text-right ml-auto"
                          aria-label={`Quantity to invoice for ${l.description || 'line'}`}
                        />
                      </Td>
                      <Td numeric className={backordered > 0 ? 'text-amber-600 font-semibold' : 'text-navy/40'}>
                        {fmtQty(backordered)}
                      </Td>
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
          </div>

          <div className="flex items-center justify-between rounded-lg bg-navy/5 px-4 py-3">
            <span className="text-sm font-semibold text-navy/70">Invoice Total (before tax)</span>
            <span className="text-lg font-bold text-navy tabular-nums">
              {formatCurrency(invoiceNowTotal.toFixed(2))}
            </span>
          </div>
        </div>
      )}
      {creditLimit.dialog}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function SalesOrdersPage() {
  // useFocusId / useNewParam read the URL (useSearchParams), which needs a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <SalesOrdersPageContent />
    </Suspense>
  );
}

function SalesOrdersPageContent() {
  const [orders, setOrders] = useState<SalesOrder[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [items, setItems] = useState<PricedLineItem[]>([]);
  const [taxRates, setTaxRates] = useState<TaxRate[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [initialCustomerId, setInitialCustomerId] = useState('');

  // Invoice (convert) state
  const [invoiceTarget, setInvoiceTarget] = useState<SalesOrder | null>(null);
  // Edit state (wave2 sales C1)
  const [editTarget, setEditTarget] = useState<SalesOrderDetail | null>(null);
  /** Remounts the form: Revert / Clear, and moving to another sales order (Previous / Next). */
  const [formKey, setFormKey] = useState(0);

  async function openEdit(order: SalesOrder) {
    try {
      setEditTarget(await api.get<SalesOrderDetail>(`/api/sales-orders/${order.id}`));
    } catch (err: unknown) {
      toast(err instanceof Error ? err.message : 'Could not open the sales order.', 'danger');
    }
  }

  const nav = useAdjacentTransactions(orders, editTarget?.id ?? null, (o) => o.date, (o) => o.orderNumber);
  async function goTo(o: SalesOrder) {
    await openEdit(o);
    setShowNew(false);
    setFormKey((k) => k + 1);
  }

  const customerMap = Object.fromEntries(customers.map((c) => [c.id, c.displayName]));

  // salesar: QB Edit > Void / Delete Sales Order (Ctrl+D), with QB's confirmation. An order
  // something was invoiced from can't be voided or deleted (the server says so too).
  const canVoidDelete = useCanVoidDelete('sales_order');
  const voidDelete = useVoidDelete('sales_order', async (_what, id) => {
    if (editTarget?.id === id) setEditTarget(null);
    await fetchData();
  });
  const orderLocked = (o: { status: string; convertedInvoiceId: string | null }) => o.status === 'partial' || !!o.convertedInvoiceId;
  const voidDeleteTarget = (o: { id: string; refNumber?: string | null; orderNumber: number; status: string }) => ({
    id: o.id,
    number: docNo(o.refNumber, o.orderNumber),
    status: o.status,
  });

  // Close (QB: mark the sales order closed): cancels whatever is still on backorder. It is the way
  // out for a partly invoiced order, which can't be voided or deleted. Asks first: the server
  // never reopens a closed order.
  const [closeTarget, setCloseTarget] = useState<SalesOrder | null>(null);
  const [closing, setClosing] = useState(false);
  async function handleClose(order: SalesOrder) {
    setClosing(true);
    try {
      await api.post(`/api/sales-orders/${order.id}`, { action: 'status', status: 'closed' });
      toast(`Sales Order #${docNo(order.refNumber, order.orderNumber)} closed.`, 'success');
      if (editTarget?.id === order.id) setEditTarget(null);
      await fetchData();
    } catch (err: unknown) {
      toast(err instanceof Error ? err.message : 'Could not close the sales order.', 'danger');
    } finally {
      setClosing(false);
      setCloseTarget(null);
    }
  }
  const closeButton = (order: SalesOrder, compact: boolean) => (
    <Button
      type="button"
      variant={compact ? 'ghost' : 'secondary'}
      size="sm"
      onClick={() => setCloseTarget(order)}
      title="Close the sales order: nothing more is invoiced from it and whatever is on backorder is cancelled"
    >
      {compact && <CheckSquare className="h-3.5 w-3.5" />} Close Order
    </Button>
  );

  const fetchData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [orderList, custList] = await Promise.all([
        api.get<SalesOrder[]>('/api/sales-orders'),
        api.get<Customer[]>('/api/customers'),
      ]);
      setOrders(orderList);
      setCustomers(custList);
      api
        .get<{ items: PricedLineItem[] }>('/api/items')
        .then((r) => setItems(r.items ?? []))
        .catch(() => {
          // Non-fatal; lines can still be typed without an item.
        });
      api
        // Inactive items too: an edited order still shows (and taxes at) its saved item.
        .get<TaxRate[]>('/api/tax-rates?includeInactive=true')
        .then((r) => setTaxRates(Array.isArray(r) ? r : []))
        .catch(() => {
          // Non-fatal; the tax picker just stays empty.
        });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load sales orders.';
      setLoadError(msg);
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Quick Actions / Ctrl shortcuts land here with ?new=1 (&customerId=... from Customer Center);
  // drill-downs (Inventory Center, the transaction log) with ?focus=<id> — open that order.
  useNewParam((params?: URLSearchParams) => {
    const cid = params?.get('customerId') ?? (typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('customerId') : null);
    setEditTarget(null);
    setInitialCustomerId(cid ?? '');
    setShowNew(true);
  });
  const [focusedId, setFocusedId] = useState<string | null>(null);
  useFocusId(true, (id) => {
    setFocusedId(id);
    void openEdit({ id } as SalesOrder);
  });

  const visibleOrders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return orders.filter((o) => {
      if (statusFilter && o.status !== statusFilter) return false;
      if (!q) return true;
      const num = docNo(o.refNumber, o.orderNumber).toLowerCase();
      const cust = (customerMap[o.customerId] ?? '').toLowerCase();
      return (
        num.includes(q) ||
        cust.includes(q) ||
        (o.memo ?? '').toLowerCase().includes(q) ||
        (o.poNumber ?? '').toLowerCase().includes(q)
      );
    });
  }, [orders, search, statusFilter, customerMap]);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Sales Orders"
        icon={FileCheck}
        action={
          <div className="flex items-center gap-2">
            <Link href="/so-fulfillment">
              <Button variant="secondary">
                <PackageCheck className="h-4 w-4" /> Fulfillment Worksheet
              </Button>
            </Link>
            <Button onClick={() => { setInitialCustomerId(''); setShowNew(true); }}>
              <Plus className="h-4 w-4" /> New Sales Order
            </Button>
          </div>
        }
      />

      {!loading && orders.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3" data-filter-form="">
          <SearchInput
            id="sales-orders-search"
            aria-label="Search sales orders"
            placeholder="Search by order #, customer, PO #, or memo…"
            value={search}
            onChange={setSearch}
          />
          <Select
            aria-label="Filter sales orders by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="w-48 bg-white"
          >
            <option value="">All statuses ({orders.length})</option>
            <option value="open">Open</option>
            <option value="partial">Partial</option>
            <option value="closed">Closed</option>
            <option value="void">Void</option>
          </Select>
          {(search || statusFilter) && (
            <span className="text-xs text-navy/50">
              Showing {visibleOrders.length} of {orders.length}
            </span>
          )}
        </div>
      )}

      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-20 text-navy/40">
            <Spinner className="h-6 w-6" />
          </div>
        ) : loadError && orders.length === 0 ? (
          <LoadFailed message={loadError} onRetry={() => void fetchData()} retrying={loading} />
        ) : orders.length === 0 ? (
          <EmptyState
            icon={FileCheck}
            title="No sales orders yet"
            message="Create your first sales order to get started."
            action={
              <Button onClick={() => { setInitialCustomerId(''); setShowNew(true); }}>
                <Plus className="h-4 w-4" /> New Sales Order
              </Button>
            }
          />
        ) : visibleOrders.length === 0 ? (
          <div className="py-12 text-center text-sm text-navy/50">
            No sales orders match your filter.{' '}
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
              <Tr>
                <Th>Order #</Th>
                <Th>Customer</Th>
                <Th>Date</Th>
                <Th numeric>Total</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </Tr>
            </thead>
            <tbody>
              {visibleOrders.map((order) => (
                <Tr key={order.id} className={order.id === focusedId ? 'bg-electric/10' : undefined}>
                  <Td className="font-semibold text-navy">#{docNo(order.refNumber, order.orderNumber)}</Td>
                  <Td>{customerMap[order.customerId] ?? '—'}</Td>
                  <Td className="text-navy/70">{formatDate(order.date)}</Td>
                  <Td numeric className="font-medium">
                    {formatCurrency(order.total)}
                  </Td>
                  <Td>
                    <Badge tone={statusTone(order.status)}>{statusLabel(order.status, order.convertedInvoiceId)}</Badge>
                  </Td>
                  <Td className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      {/* A voided sales order prints marked VOID and is not emailed */}
                      <FormSendButtons kind="sales_order" id={order.id} canEmail={order.status !== 'void'} />
                      {(order.status === 'open' || order.status === 'partial') && (
                        <Button
                          variant="ghost"
                          size="sm"
                          title="Edit sales order"
                          aria-label="Edit sales order"
                          onClick={() => openEdit(order)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      {(order.status === 'open' || order.status === 'partial') && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setInvoiceTarget(order)}
                          title={
                            order.status === 'partial'
                              ? 'Invoice the backordered quantity'
                              : 'Create an invoice (full or partial)'
                          }
                        >
                          <ArrowRight className="h-3.5 w-3.5" />
                          {order.status === 'partial' ? 'Invoice Backorder' : 'Invoice'}
                        </Button>
                      )}
                      {(order.status === 'open' || order.status === 'partial') && closeButton(order, true)}
                      {order.convertedInvoiceId && (
                        <>
                          <Link
                            href={`/invoices?focus=${order.convertedInvoiceId}`}
                            className="px-2 py-1 text-xs font-semibold text-electric hover:underline"
                            title="Open the linked invoice"
                          >
                            View Invoice
                          </Link>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              window.open(
                                `/api/invoices/${order.convertedInvoiceId}/packing-slip`,
                                '_blank',
                              )
                            }
                            title="Print packing slip (no prices) for the linked invoice"
                          >
                            <Printer className="h-3.5 w-3.5" /> Packing Slip
                          </Button>
                        </>
                      )}
                      {!orderLocked(order) && (
                        <VoidDeleteButtons
                          compact
                          target={voidDeleteTarget(order)}
                          allowed={canVoidDelete}
                          canVoid={order.status !== 'void'}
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

      {/* Summary footer */}
      {orders.length > 0 && !loading && (
        <div className="mt-4 flex gap-6 text-sm text-navy/50">
          <span>
            {orders.length} order{orders.length !== 1 ? 's' : ''}
          </span>
          <span>
            Open:{' '}
            <span className="font-semibold text-navy/70">
              {orders.filter((o) => o.status === 'open').length}
            </span>
          </span>
          <span>
            Partially invoiced:{' '}
            <span className="font-semibold text-amber-600">
              {orders.filter((o) => o.status === 'partial').length}
            </span>
          </span>
          <span>
            Open total:{' '}
            <span className="font-semibold text-navy/70">
              {formatCurrency(
                orders
                  .filter((o) => o.status === 'open' || o.status === 'partial')
                  .reduce((s, o) => s + Number(o.total), 0)
                  .toFixed(2),
              )}
            </span>
          </span>
        </div>
      )}

      <NewOrderModal
        key={formKey}
        nav={
          <TransactionNav
            sourceRef={null}
            onPrevious={nav.prev ? () => void goTo(nav.prev!) : null}
            onNext={nav.next ? () => void goTo(nav.next!) : null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`${formKey}:${editTarget?.id ?? 'new'}`}
          />
        }
        open={showNew || !!editTarget}
        editing={editTarget}
        initialCustomerId={initialCustomerId}
        onClose={() => {
          setShowNew(false);
          setEditTarget(null);
          setInitialCustomerId('');
        }}
        customers={customers}
        onCustomerAdded={(c) => setCustomers((prev) => (prev.some((x) => x.id === c.id) ? prev : [...prev, c]))}
        items={items}
        onItemAdded={(it) => setItems((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]))}
        taxRates={taxRates}
        onCreated={fetchData}
        footerExtra={
          editTarget ? (
            <>
              {(editTarget.status === 'open' || editTarget.status === 'partial') && closeButton(editTarget, false)}
              {!orderLocked(editTarget) && (
                <VoidDeleteButtons
                  target={voidDeleteTarget(editTarget)}
                  allowed={canVoidDelete}
                  canVoid={editTarget.status !== 'void'}
                  request={voidDelete.request}
                />
              )}
            </>
          ) : null
        }
      />
      {voidDelete.dialog}

      <ConfirmDialog
        open={!!closeTarget}
        title={`Close Sales Order #${docNo(closeTarget?.refNumber, closeTarget?.orderNumber ?? '')}?`}
        message={
          closeTarget?.status === 'partial'
            ? 'Nothing more can be invoiced from it, and whatever is still on backorder is cancelled. The invoices already made from it are not changed. A closed sales order cannot be reopened or edited.'
            : 'Nothing can be invoiced from it any more. A closed sales order cannot be reopened or edited.'
        }
        confirmLabel="Close Order"
        loading={closing}
        onConfirm={() => {
          if (closeTarget) void handleClose(closeTarget);
        }}
        onClose={() => setCloseTarget(null)}
      />

      <InvoiceModal
        open={!!invoiceTarget}
        order={invoiceTarget}
        onClose={() => setInvoiceTarget(null)}
        onInvoiced={fetchData}
      />
    </main>
  );
}
