'use client';

import { Suspense, useEffect, useMemo, useState, useCallback } from 'react';
import Link from 'next/link';
import {
  ShoppingCart,
  Plus,
  PlusCircle,
  MinusCircle,
  ArrowRight,
  Download,
  CheckSquare,
  Pencil,
  Mail,
  RotateCcw,
} from 'lucide-react';
import {
  AmountInput,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Input,
  SearchInput,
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
  toastError,
  useGridKeys,
} from '@/components/ui';
import { api } from '@/lib/client';
import { useFocusParam, useNewParam } from '@/lib/useFocusParam';
import { todayISO } from '@/lib/dates';
import { usePreferences } from '@/lib/usePreferences';
import { confirmClassAssigned } from '@/lib/formPrefs';
// wave2 prefs: Memorize (Ctrl+M)
import MemorizeButton from '@/components/MemorizeButton';
import { VoidDeleteButtons, useCanVoidDelete, useVoidDelete } from '@/components/sales/VoidDeleteButtons';
import { formatCurrency } from '@/lib/money';
import { billItemLineAmount, poLineAmount, sumLineAmounts } from '@/lib/purchaseLineMath';
import { formatDate } from '@/lib/utils';
import {
  DocNumberField,
  docNo,
  useDocNumber,
  useDuplicateNumberConfirm,
} from '@/components/sales/DocNumberField';
import { TransactionNav, useAdjacentTransactions } from '@/components/TransactionNav';
import { saveWithDuplicateCheck } from '@/lib/purchasesClient';
import AttachmentPanel from '@/components/AttachmentPanel'; // J9 Doc Center
import { SaveAndNewButton } from '@/components/FormShortcuts';
import NameField from '@/components/NameField';
import LoadFailed from '@/components/LoadFailed';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Vendor {
  id: string;
  displayName: string;
  email?: string | null;
}

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
}

interface Item {
  id: string;
  name: string;
  type: string;
}

type PoStatus = 'open' | 'partial' | 'closed' | 'void';

interface PurchaseOrder {
  id: string;
  poNumber: number;
  /** P.O. No. the user typed / sees. */
  refNumber?: string | null;
  vendorId: string;
  date: string;
  expectedDate: string | null;
  total: string;
  status: PoStatus;
  convertedBillId: string | null;
  /** Closed with the Close button (not by billing everything): it can be reopened. */
  closedManually?: boolean;
  memo: string | null;
  /** purchbank: Ship To typed on the P.O. or a drop-ship customer's (null = the company address). */
  shipTo?: ShipTo | null;
  shipToCustomerId?: string | null;
  /** 0106: Ship Via and F.O.B. (printed in the template's fields of the same names). */
  shipVia?: string | null;
  fob?: string | null;
}

interface ShipTo {
  name?: string;
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
}

interface NamedRow {
  id: string;
  name?: string;
  displayName?: string;
  customerId?: string | null;
  isActive?: boolean;
}

interface PoLine {
  id: string;
  itemId: string | null;
  accountId: string | null;
  description: string | null;
  quantity: string;
  rate: string;
  amount: string;
  quantityBilled: string;
  lineOrder: number;
  customerId?: string | null;
  jobId?: string | null;
  classId?: string | null;
}

interface PoDetail extends PurchaseOrder {
  lines: PoLine[];
}

interface LineRow {
  /** Saved line id (edit mode) - sent back so received/billed quantities stay linked. */
  id?: string;
  /** Quantity already received or billed from this line (edit mode). */
  billed?: number;
  itemId: string;
  accountId: string;
  description: string;
  quantity: string;
  rate: string;
  /** QB Customer:Job column: '' | 'c:<customerId>' | 'j:<jobId>'. */
  custJob?: string;
  classId?: string;
}

/** Ship To choice on the P.O.: the company's address, a customer (drop ship) or a typed address. */
type ShipMode = 'company' | 'customer' | 'address';

const EMPTY_SHIP: Required<Omit<ShipTo, 'country'>> = { name: '', line1: '', line2: '', city: '', state: '', zip: '' };

/** The request fields a line's Customer:Job choice sends. */
function custJobFields(value: string | undefined, jobs: NamedRow[]): { customerId: string | null; jobId: string | null } {
  if (!value) return { customerId: null, jobId: null };
  if (value.startsWith('j:')) {
    const jobId = value.slice(2);
    return { customerId: jobs.find((j) => j.id === jobId)?.customerId ?? null, jobId };
  }
  return { customerId: value.slice(2), jobId: null };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statusTone(status: PoStatus): 'info' | 'success' | 'warning' | 'neutral' | 'danger' {
  if (status === 'open') return 'info';
  if (status === 'partial') return 'warning';
  if (status === 'closed') return 'success';
  return 'danger';
}

function statusLabel(status: PoStatus): string {
  if (status === 'open') return 'Open';
  if (status === 'partial') return 'Partially Billed';
  if (status === 'closed') return 'Closed';
  return 'VOID';
}

/** The PO total as lib/services/purchaseOrders.ts saves it: the sum of round2(qty × rate) lines. */
function computeTotal(lines: LineRow[]): number {
  return sumLineAmounts(lines.map((line) => poLineAmount(line.quantity, line.rate))).toNumber();
}

function lineRemaining(line: PoLine): number {
  return Math.max(0, (parseFloat(line.quantity) || 0) - (parseFloat(line.quantityBilled) || 0));
}

const EMPTY_LINE: LineRow = { itemId: '', accountId: '', description: '', quantity: '', rate: '' };

// ---------------------------------------------------------------------------
// New PO Modal
// ---------------------------------------------------------------------------

interface NewPoModalProps {
  open: boolean;
  onClose: () => void;
  vendors: Vendor[];
  onVendorAdded: (vendor: Vendor) => void;
  accounts: Account[];
  items: Item[];
  onCreated: () => void;
  /** When set, edits this saved PO (PATCH) instead of creating one. */
  editId?: string | null;
  /** Vendor prefilled when launched from Vendor Center (?new=1&vendorId=...). */
  initialVendorId?: string;
  /** QB's Previous / Next / Revert / Journal toolbar (components/TransactionNav.tsx). */
  nav?: React.ReactNode;
  /** salesar: the saved PO's Void / Delete buttons (Ctrl+D), drawn in the footer. */
  footerExtra?: React.ReactNode;
}

function NewPoModal({ open, onClose, vendors, onVendorAdded, accounts, items, onCreated, editId, initialVendorId = '', nav = null, footerExtra = null }: NewPoModalProps) {
  const [vendorId, setVendorId] = useState('');
  const [date, setDate] = useState(() => todayISO());
  const [expectedDate, setExpectedDate] = useState('');
  const [memo, setMemo] = useState('');
  const [shipVia, setShipVia] = useState('');
  const [fob, setFob] = useState('');
  const [lines, setLines] = useState<LineRow[]>([{ ...EMPTY_LINE }]);
  const [saving, setSaving] = useState(false);
  // purchbank: Ship To, and the Customer:Job / Class lists for the lines.
  const [shipMode, setShipMode] = useState<ShipMode>('company');
  const [shipCustomerId, setShipCustomerId] = useState('');
  const [shipAddr, setShipAddr] = useState({ ...EMPTY_SHIP });
  const [savedShip, setSavedShip] = useState<ShipTo | null>(null);
  const [customerList, setCustomerList] = useState<NamedRow[]>([]);
  const [jobList, setJobList] = useState<NamedRow[]>([]);
  const [classList, setClassList] = useState<NamedRow[]>([]);
  const prefs = usePreferences();
  useEffect(() => {
    if (!open) return;
    let live = true;
    Promise.all([
      api.get<NamedRow[]>('/api/customers').catch(() => [] as NamedRow[]),
      api.get<NamedRow[]>('/api/jobs').catch(() => [] as NamedRow[]),
      api.get<NamedRow[]>('/api/classes').catch(() => [] as NamedRow[]),
    ]).then(([c, j, k]) => {
      if (!live) return;
      setCustomerList(Array.isArray(c) ? c : []);
      setJobList(Array.isArray(j) ? j.filter((x) => x.isActive !== false) : []);
      setClassList(Array.isArray(k) ? k.filter((x) => x.isActive !== false) : []);
    });
    return () => {
      live = false;
    };
  }, [open]);
  const customerName = (id: string | null | undefined) => customerList.find((c) => c.id === id)?.displayName ?? '';
  // Customer:Job choices: each customer, then its jobs (QB "Customer:Job").
  const custJobChoices: Array<{ value: string; label: string }> = customerList.flatMap((c) => [
    { value: `c:${c.id}`, label: c.displayName ?? '' },
    ...jobList.filter((j) => j.customerId === c.id).map((j) => ({ value: `j:${j.id}`, label: `${c.displayName}:${j.name}` })),
  ]);

  const [loadingEdit, setLoadingEdit] = useState(false);
  // P.O. No. (next number on a new PO; the saved one once the edited PO has loaded).
  const [editRef, setEditRef] = useState<string | null>(null);
  const docNumber = useDocNumber('purchase_order', open, editId ? (editRef ?? '') : null);
  const dupConfirm = useDuplicateNumberConfirm();

  // Reset form when modal opens (or load the saved PO when editing).
  useEffect(() => {
    if (!open) return;
    setVendorId(editId ? '' : initialVendorId);
    setDate(todayISO());
    setExpectedDate('');
    setMemo('');
    setShipVia('');
    setFob('');
    setLines([{ ...EMPTY_LINE }]);
    setEditRef(null);
    setShipMode('company');
    setShipCustomerId('');
    setShipAddr({ ...EMPTY_SHIP });
    setSavedShip(null);
    if (!editId) return;
    let cancelled = false;
    setLoadingEdit(true);
    api
      .get<PoDetail>(`/api/purchase-orders/${editId}`)
      .then((po) => {
        if (cancelled) return;
        setVendorId(po.vendorId);
        setEditRef(docNo(po.refNumber, po.poNumber));
        setDate(String(po.date).slice(0, 10));
        setExpectedDate(po.expectedDate ? String(po.expectedDate).slice(0, 10) : '');
        setMemo(po.memo ?? '');
        setShipVia(po.shipVia ?? '');
        setFob(po.fob ?? '');
        const ship = po.shipTo ?? null;
        setSavedShip(ship);
        if (po.shipToCustomerId) {
          setShipMode('customer');
          setShipCustomerId(po.shipToCustomerId);
        } else if (ship) {
          setShipMode('address');
          setShipAddr({
            name: ship.name ?? '',
            line1: ship.line1 ?? '',
            line2: ship.line2 ?? '',
            city: ship.city ?? '',
            state: ship.state ?? '',
            zip: ship.zip ?? '',
          });
        }
        setLines(
          po.lines.length > 0
            ? po.lines.map((l) => ({
                id: l.id,
                billed: parseFloat(l.quantityBilled) || 0,
                itemId: l.itemId ?? '',
                accountId: l.accountId ?? '',
                description: l.description ?? '',
                quantity: String(parseFloat(l.quantity)),
                rate: String(parseFloat(l.rate)),
                custJob: l.jobId ? `j:${l.jobId}` : l.customerId ? `c:${l.customerId}` : '',
                classId: l.classId ?? '',
              }))
            : [{ ...EMPTY_LINE }],
        );
      })
      .catch((err) => {
        toastError(err, 'Could not load this purchase order.');
        onClose();
      })
      .finally(() => {
        if (!cancelled) setLoadingEdit(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editId, initialVendorId]);

  function updateLine(idx: number, field: keyof LineRow, value: string) {
    setLines((prev) => {
      const next = [...prev];
      next[idx] = { ...next[idx], [field]: value };
      return next;
    });
  }

  function addLine() {
    setLines((prev) => [...prev, { ...EMPTY_LINE }]);
  }

  function removeLine(idx: number) {
    // Lines already received or billed must stay on the PO.
    setLines((prev) => (prev[idx]?.billed ? prev : prev.filter((_, i) => i !== idx)));
  }

  // Line-grid keys: Enter / Down next line (adds one at the end), Ctrl+Insert, Ctrl+D.
  const grid = useGridKeys({ addRow: addLine, removeRow: removeLine, disabled: saving });

  const liveTotal = computeTotal(lines);

  // Only expense/asset accounts are valid targets for PO lines.
  const eligibleAccounts = accounts.filter(
    (a) => a.type === 'expense' || a.type === 'asset',
  );

  async function handleSubmit() {
    if (!vendorId) { toast('Please select a vendor.', 'danger'); return; }
    if (!date) { toast('Please enter a PO date.', 'danger'); return; }
    const validLines = lines.filter(
      (l) => l.itemId || l.accountId || l.description || l.quantity || l.rate,
    );
    if (validLines.length === 0) { toast('Add at least one line item.', 'danger'); return; }
    for (let i = 0; i < validLines.length; i++) {
      const l = validLines[i];
      if (!l.accountId && !l.itemId) {
        toast(`Line ${i + 1}: please select an item or an account.`, 'danger'); return;
      }
      if (!l.quantity || parseFloat(l.quantity) <= 0) {
        toast(`Line ${i + 1}: quantity must be a positive number.`, 'danger'); return;
      }
      if (!l.rate || parseFloat(l.rate) < 0) {
        toast(`Line ${i + 1}: rate cannot be negative.`, 'danger'); return;
      }
    }

    if (shipMode === 'customer' && !shipCustomerId) {
      toast('Pick the customer to ship to, or choose another Ship To.', 'danger');
      return;
    }
    // Class tracking "Warn me when a transaction has no class": a PO's classes are on its lines.
    if (!confirmClassAssigned(null, prefs, validLines)) return;
    setSaving(true);
    try {
      const lineBody = validLines.map((l) => ({
        ...(l.id ? { id: l.id } : {}),
        itemId: l.itemId || null,
        accountId: l.accountId || null,
        description: l.description || null,
        quantity: l.quantity,
        rate: l.rate,
        ...custJobFields(l.custJob, jobList),
        classId: l.classId || null,
      }));
      // Ship To: the company (nothing), a customer (their shipping address) or the typed address.
      const shipBody =
        shipMode === 'customer'
          ? { shipToCustomerId: shipCustomerId, shipTo: null }
          : shipMode === 'address'
            ? { shipToCustomerId: null, shipTo: { ...shipAddr } }
            : { shipToCustomerId: null, shipTo: null };
      const saved = await dupConfirm.run((allowDuplicateNumber) =>
        editId
          ? api.patch<PurchaseOrder>(`/api/purchase-orders/${editId}`, {
              vendorId,
              refNumber: docNumber.payload,
              allowDuplicateNumber,
              date,
              expectedDate: expectedDate || null,
              memo: memo || null,
              shipVia: shipVia.trim() || null,
              fob: fob.trim() || null,
              lines: lineBody,
              ...shipBody,
            })
          : api.post<PurchaseOrder>('/api/purchase-orders', {
              vendorId,
              refNumber: docNumber.payload,
              allowDuplicateNumber,
              date,
              expectedDate: expectedDate || undefined,
              memo: memo || undefined,
              shipVia: shipVia.trim() || undefined,
              fob: fob.trim() || undefined,
              lines: lineBody,
              ...shipBody,
            }),
      );
      if (saved === undefined) return;
      const savedNo = saved ? docNo(saved.refNumber, saved.poNumber) : '';
      toast(
        editId ? `Purchase order ${savedNo ? `#${savedNo} ` : ''}updated.` : `Purchase order ${savedNo ? `#${savedNo} ` : ''}created.`,
        'success',
      );
      onCreated();
      onClose();
    } catch (err: unknown) {
      toastError(err, editId ? 'Failed to save changes.' : 'Failed to create purchase order.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editId ? `Edit Purchase Order${editRef ? ` #${editRef}` : ''}` : 'New Purchase Order'}
      size="lg"
      footer={
        <>
          <MemorizeButton
            docType="purchase_order"
            shortcut={open}
            defaultName={vendors.find((v) => v.id === vendorId)?.displayName}
            getTemplate={() => {
              if (!vendorId) return 'Pick a vendor before memorizing.';
              const valid = lines.filter((l) => (l.itemId || l.accountId) && l.quantity && l.rate);
              if (valid.length === 0) return 'Add at least one complete line before memorizing.';
              return {
                vendorId,
                date,
                expectedDate: expectedDate || undefined,
                memo: memo || undefined,
                shipVia: shipVia.trim() || undefined,
                fob: fob.trim() || undefined,
                lines: valid.map((l) => ({
                  itemId: l.itemId || null,
                  accountId: l.accountId || null,
                  description: l.description || null,
                  quantity: l.quantity,
                  rate: l.rate,
                  ...custJobFields(l.custJob, jobList),
                  classId: l.classId || null,
                })),
                ...(shipMode === 'customer' && shipCustomerId
                  ? { shipToCustomerId: shipCustomerId }
                  : shipMode === 'address'
                    ? { shipTo: { ...shipAddr } }
                    : {}),
              };
            }}
          />
          {footerExtra}
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {editId ? 'Cancel edit' : 'Cancel'}
          </Button>
          <SaveAndNewButton disabled={saving || loadingEdit} />
          <Button onClick={handleSubmit} loading={saving} disabled={loadingEdit}>
            Save &amp; Close
          </Button>
        </>
      }
    >
      <div className="space-y-4" data-qb-tab-order="">
        {nav}
        {editId && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            Lines you have already received or billed can&apos;t be removed, and their quantity can&apos;t go
            below what was received or billed. Everything else can be changed.
          </div>
        )}
        {loadingEdit && (
          <div className="flex items-center gap-2 text-sm text-navy/50">
            <Spinner className="h-4 w-4" /> Loading purchase order...
          </div>
        )}
        {/* Vendor */}
        <div>
          <Label htmlFor="po-vendor">Vendor *</Label>
          <NameField
            id="po-vendor"
            nameType="vendor"
            autoFocus
            value={vendorId}
            choices={vendors.map((v) => ({ id: v.id, label: v.displayName }))}
            placeholder="Select a vendor…"
            onChange={setVendorId}
            onAdded={(created) => {
              onVendorAdded({ id: created.id, displayName: created.label });
              return created.id;
            }}
          />
        </div>

        {/* P.O. No. + dates */}
        {dupConfirm.dialog}
        <div className="grid grid-cols-3 gap-3">
          <DocNumberField id="po-number" label="P.O. No." value={docNumber.value} onChange={docNumber.setValue} />
          <div>
            <Label htmlFor="po-date">PO Date *</Label>
            <Input
              id="po-date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="po-expected">Expected Date</Label>
            <Input
              id="po-expected"
              type="date"
              value={expectedDate}
              onChange={(e) => setExpectedDate(e.target.value)}
            />
          </div>
        </div>

        {/* Ship To (QB: the company, a customer for a drop ship, or any address) */}
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="po-ship-mode">Ship To</Label>
              <Select id="po-ship-mode" value={shipMode} onChange={(e) => setShipMode(e.target.value as ShipMode)}>
                <option value="company">Our company address</option>
                <option value="customer">A customer (drop ship)</option>
                <option value="address">Another address…</option>
              </Select>
            </div>
            {shipMode === 'customer' && (
              <div>
                <Label htmlFor="po-ship-customer">Customer</Label>
                <Select id="po-ship-customer" value={shipCustomerId} onChange={(e) => setShipCustomerId(e.target.value)}>
                  <option value="">Select a customer…</option>
                  {shipCustomerId && !customerList.some((c) => c.id === shipCustomerId) && (
                    <option value={shipCustomerId}>{savedShip?.name || '(customer)'}</option>
                  )}
                  {customerList.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.displayName}
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>
          {shipMode === 'customer' && (
            <p className="text-xs text-navy/50">
              The order ships to {customerName(shipCustomerId) || 'the customer'}&apos;s shipping address (printed in the
              P.O.&apos;s Ship To).
            </p>
          )}
          {shipMode === 'address' && (
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  ['name', 'Name'],
                  ['line1', 'Address'],
                  ['line2', 'Address line 2'],
                  ['city', 'City'],
                  ['state', 'State'],
                  ['zip', 'ZIP'],
                ] as const
              ).map(([k, label]) => (
                <div key={k}>
                  <Label htmlFor={`po-ship-${k}`}>{label}</Label>
                  <Input
                    id={`po-ship-${k}`}
                    value={shipAddr[k]}
                    maxLength={255}
                    onChange={(e) => setShipAddr((a) => ({ ...a, [k]: e.target.value }))}
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* QB P.O. Ship Via and F.O.B. (printed in the template's fields of the same names). */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="po-ship-via">Ship Via</Label>
            <Input id="po-ship-via" value={shipVia} maxLength={100} placeholder="e.g. UPS Ground" onChange={(e) => setShipVia(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="po-fob">F.O.B.</Label>
            <Input id="po-fob" value={fob} maxLength={100} onChange={(e) => setFob(e.target.value)} />
          </div>
        </div>

        {/* Line items */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <Label className="mb-0">Line Items</Label>
            <Button type="button" variant="ghost" size="sm" onClick={addLine}>
              <PlusCircle className="h-4 w-4" /> Add line
            </Button>
          </div>

          <div className="rounded-lg border border-slate-200 overflow-hidden" onKeyDown={grid.onKeyDown}>
            {/* Header row */}
            <div className="grid grid-cols-[1.1fr_1.1fr_1fr_70px_80px_28px] gap-2 bg-slate-50 px-3 py-2 text-xs font-semibold text-navy/60 border-b border-slate-200">
              <span>Item</span>
              <span>Account</span>
              <span>Description</span>
              <span>Qty</span>
              <span>Rate</span>
              <span />
            </div>

            {lines.map((line, idx) => (
              <div
                key={idx}
                data-grid-row
                className="grid grid-cols-[1.1fr_1.1fr_1fr_70px_80px_28px] gap-2 items-center px-3 py-2 border-b border-slate-100 last:border-b-0"
              >
                <Select
                  value={line.itemId}
                  onChange={(e) => updateLine(idx, 'itemId', e.target.value)}
                >
                  <option value="">Item…</option>
                  {items.map((it) => (
                    <option key={it.id} value={it.id}>
                      {it.name}
                    </option>
                  ))}
                </Select>
                <Select
                  value={line.accountId}
                  onChange={(e) => updateLine(idx, 'accountId', e.target.value)}
                >
                  <option value="">{line.itemId ? 'Account (optional)…' : 'Account…'}</option>
                  {eligibleAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
                </Select>
                <Input
                  placeholder="Description"
                  value={line.description}
                  onChange={(e) => updateLine(idx, 'description', e.target.value)}
                />
                <div>
                  <AmountInput
                    placeholder="1"
                    notMoney
                    decimals={4}
                    value={line.quantity}
                    onChange={(e) => updateLine(idx, 'quantity', e.target.value)}
                  />
                  {line.billed ? (
                    <p className="mt-0.5 text-[10px] leading-tight text-amber-700">
                      received/billed: {line.billed}
                    </p>
                  ) : null}
                </div>
                <AmountInput
                  placeholder="0.00"
                  decimals={4}
                  value={line.rate}
                  onChange={(e) => updateLine(idx, 'rate', e.target.value)}
                />
                <button
                  type="button"
                  onClick={() => removeLine(idx)}
                  disabled={lines.length === 1 || Boolean(line.billed)}
                  title={line.billed ? 'Already received or billed - this line stays on the PO' : 'Remove line'}
                  className="text-navy/30 hover:text-red-500 disabled:opacity-20 transition-colors flex items-center justify-center"
                  aria-label="Remove line"
                >
                  <MinusCircle className="h-4 w-4" />
                </button>
                {(() => {
                  const showLineClass =
                    (prefs.company.classTrackingEnabled && classList.length > 0) || Boolean(line.classId);
                  const showCustJob = custJobChoices.length > 0 || Boolean(line.custJob);
                  if (!showCustJob && !showLineClass) return null;
                  return (
                    <div className={`col-span-6 grid gap-2 ${showCustJob && showLineClass ? 'grid-cols-2' : 'grid-cols-1'}`}>
                      {showCustJob && (
                        <Select
                          aria-label={`Line ${idx + 1} customer:job`}
                          value={line.custJob ?? ''}
                          onChange={(e) => updateLine(idx, 'custJob', e.target.value)}
                        >
                          <option value="">Customer:Job (none)</option>
                          {line.custJob && !custJobChoices.some((c) => c.value === line.custJob) && (
                            <option value={line.custJob}>(customer or job)</option>
                          )}
                          {custJobChoices.map((c) => (
                            <option key={c.value} value={c.value}>
                              {c.label}
                            </option>
                          ))}
                        </Select>
                      )}
                      {showLineClass && (
                        <Select
                          aria-label={`Line ${idx + 1} class`}
                          value={line.classId ?? ''}
                          onChange={(e) => updateLine(idx, 'classId', e.target.value)}
                        >
                          <option value="">Class (none)</option>
                          {line.classId && !classList.some((c) => c.id === line.classId) && <option value={line.classId}>(class)</option>}
                          {classList.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </div>
                  );
                })()}
              </div>
            ))}
          </div>
        </div>

        {/* Memo */}
        <div>
          <Label htmlFor="po-memo">Memo</Label>
          <Input
            id="po-memo"
            placeholder="Internal notes…"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
          />
        </div>

        {/* Live total */}
        <div className="flex items-center justify-between rounded-lg bg-navy/5 px-4 py-3">
          <span className="text-sm font-semibold text-navy/70">Estimated Total</span>
          <span className="text-lg font-bold text-navy tabular-nums">
            {formatCurrency(liveTotal.toFixed(2))}
          </span>
        </div>
      </div>
      <AttachmentPanel className="mt-4" entityType="purchase_order" entityId={editId} />
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Receive & Bill modal — per-line received/billed/remaining with quantity inputs
// ---------------------------------------------------------------------------

/** GET /api/receiving/po/:id (lib/services/receiving.ts poReceivingStatus): quantities as decimal strings. */
interface PoReceivingStatus {
  lines: { lineId: string; ordered: string; received: string; billed: string }[];
}

interface ReceiveBillModalProps {
  po: PurchaseOrder | null;
  onClose: () => void;
  onBilled: () => void;
  accounts: Account[];
  items: Item[];
}

function ReceiveBillModal({ po, onClose, onBilled, accounts, items }: ReceiveBillModalProps) {
  const [detail, setDetail] = useState<PoDetail | null>(null);
  /**
   * Received and billed apart, per line id. A line's quantityBilled counts what an item receipt
   * received but nobody has billed yet, so on its own it cannot say what is billed (gap audit
   * F28-06). Null when the status could not be read: the columns then show the merged figure.
   */
  const [receiving, setReceiving] = useState<Record<string, { received: number; billed: number }> | null>(null);
  const [loading, setLoading] = useState(false);
  const [billing, setBilling] = useState(false);
  /** lineId → quantity-to-bill input value */
  const [qtyInputs, setQtyInputs] = useState<Record<string, string>>({});
  // The bill's own date and vendor reference number (QB: the bill is dated when the goods and
  // the vendor's bill arrive — today by default — not on the day the PO was written).
  const [billDate, setBillDate] = useState(() => todayISO());
  const [billNumber, setBillNumber] = useState('');

  const accountMap = Object.fromEntries(accounts.map((a) => [a.id, `${a.code} — ${a.name}`]));
  const itemMap = Object.fromEntries(items.map((it) => [it.id, it.name]));

  // Load PO detail (lines with quantityBilled) when the modal opens, and what each line received
  // and billed. The status is only shown: without it the modal still bills, as before.
  useEffect(() => {
    if (!po) {
      setDetail(null);
      setReceiving(null);
      setQtyInputs({});
      return;
    }
    let cancelled = false;
    setLoading(true);
    setReceiving(null);
    setBillDate(todayISO());
    setBillNumber('');
    api
      .get<PoReceivingStatus>(`/api/receiving/po/${po.id}`)
      .then((s) => {
        if (cancelled) return;
        setReceiving(
          Object.fromEntries(
            s.lines.map((l) => [l.lineId, { received: parseFloat(l.received) || 0, billed: parseFloat(l.billed) || 0 }]),
          ),
        );
      })
      .catch(() => {
        // Shown without the split (the merged figure under Received).
      });
    api
      .get<PoDetail>(`/api/purchase-orders/${po.id}`)
      .then((d) => {
        if (cancelled) return;
        setDetail(d);
        // Default each line's "bill now" quantity to its remaining quantity.
        setQtyInputs(
          Object.fromEntries(
            d.lines.map((l) => [l.id, String(lineRemaining(l))]),
          ),
        );
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Failed to load purchase order.';
        toast(msg, 'danger');
        onClose();
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [po?.id]);

  // The bill the conversion creates: each line round2(qty × the PO's rate) (convertToBill).
  const billTotal = detail
    ? sumLineAmounts(detail.lines.map((l) => billItemLineAmount(qtyInputs[l.id] ?? '', l.rate))).toNumber()
    : 0;

  async function handleBill() {
    if (!po || !detail) return;

    const billLines: { lineId: string; quantity: string }[] = [];
    for (const [i, l] of detail.lines.entries()) {
      const raw = qtyInputs[l.id] ?? '';
      const qty = parseFloat(raw) || 0;
      if (qty < 0) {
        toast(`Line ${i + 1}: quantity cannot be negative.`, 'danger');
        return;
      }
      if (qty === 0) continue;
      const remaining = lineRemaining(l);
      if (qty > remaining + 1e-9) {
        toast(`Line ${i + 1}: only ${remaining} remaining to bill.`, 'danger');
        return;
      }
      billLines.push({ lineId: l.id, quantity: raw });
    }
    if (billLines.length === 0) {
      toast('Enter a quantity to bill on at least one line.', 'danger');
      return;
    }

    setBilling(true);
    try {
      if (!billDate) {
        toast('Enter the bill date.', 'danger');
        return;
      }
      // QB: "This vendor already has a bill with reference number …" asks before keeping it.
      const saved = await saveWithDuplicateCheck((allowDuplicateNumber) =>
        api.post(`/api/purchase-orders/${po.id}`, {
          action: 'convert',
          lines: billLines,
          // Without a date the bill (and the stock it receives) was dated on the PO's date.
          date: billDate,
          billNumber: billNumber.trim() || null,
          allowDuplicateNumber,
        }),
      );
      if (saved === null) return;
      toast(`Bill created from PO #${docNo(po.refNumber, po.poNumber)}.`, 'success');
      onBilled();
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create bill.';
      toast(msg, 'danger');
    } finally {
      setBilling(false);
    }
  }

  return (
    <Modal
      open={!!po}
      onClose={onClose}
      title={po ? `Receive & Bill — PO #${docNo(po.refNumber, po.poNumber)}` : 'Receive & Bill'}
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={billing}>
            Cancel
          </Button>
          <Button onClick={handleBill} loading={billing} disabled={loading || !detail}>
            Create Bill
          </Button>
        </>
      }
    >
      {loading || !detail ? (
        <div className="py-10 flex items-center justify-center gap-2 text-sm text-navy/40">
          <Spinner className="h-4 w-4" /> Loading purchase order…
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-navy/70">
            Enter the quantities received to bill now. Anything left unbilled keeps the PO open
            as <strong>Partially Billed</strong>; billing every remaining quantity closes it.
            Inventory items are received into stock when the bill posts.
          </p>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="po-bill-date">Bill Date *</Label>
              <Input id="po-bill-date" type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="po-bill-ref">Ref. No.</Label>
              <Input
                id="po-bill-ref"
                placeholder="Vendor invoice #"
                maxLength={100}
                value={billNumber}
                onChange={(e) => setBillNumber(e.target.value)}
              />
            </div>
          </div>

          {(() => {
            // Received on an item receipt and not billed yet: billed from that receipt, not here.
            const waiting = receiving ? detail.lines.filter((l) => (receiving[l.id]?.received ?? 0) > (receiving[l.id]?.billed ?? 0)).length : 0;
            return waiting > 0 ? (
              <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800" data-received-not-billed>
                {waiting === 1 ? 'One line has' : `${waiting} lines have`} items received on an item receipt that are not
                billed yet. Bill them with{' '}
                <Link href="/receive-bill" className="font-medium underline">
                  Enter Bill for Received Items
                </Link>
                . Remaining is what has not been received yet.
              </p>
            ) : null;
          })()}

          <div className="rounded-lg border border-slate-200 overflow-hidden">
            <div className="grid grid-cols-[1.4fr_70px_70px_70px_80px_90px] gap-2 bg-slate-50 px-3 py-2 text-xs font-semibold text-navy/60 border-b border-slate-200">
              <span>Item / Account</span>
              <span className="text-right">Ordered</span>
              <span className="text-right">Received</span>
              <span className="text-right">Billed</span>
              <span className="text-right">Remaining</span>
              <span className="text-right">Bill Now</span>
            </div>

            {detail.lines.map((l) => {
              const remaining = lineRemaining(l);
              const label = l.itemId
                ? itemMap[l.itemId] ?? 'Item'
                : l.accountId
                  ? accountMap[l.accountId] ?? 'Account'
                  : '—';
              const status = receiving?.[l.id];
              return (
                <div
                  key={l.id}
                  data-po-line={l.id}
                  className="grid grid-cols-[1.4fr_70px_70px_70px_80px_90px] gap-2 items-center px-3 py-2 border-b border-slate-100 last:border-b-0"
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-navy">{label}</div>
                    {l.description && (
                      <div className="truncate text-xs text-navy/50">{l.description}</div>
                    )}
                  </div>
                  <span className="text-right text-sm tabular-nums text-navy/70">
                    {parseFloat(l.quantity) || 0}
                  </span>
                  <span className="text-right text-sm tabular-nums text-navy/70" data-col="received">
                    {status ? status.received : parseFloat(l.quantityBilled) || 0}
                  </span>
                  <span
                    className="text-right text-sm tabular-nums text-navy/70"
                    data-col="billed"
                    title={status ? undefined : 'Could not read what is billed apart from what is received.'}
                  >
                    {status ? status.billed : '—'}
                  </span>
                  <span
                    className={`text-right text-sm tabular-nums font-medium ${
                      remaining > 0 ? 'text-navy' : 'text-navy/30'
                    }`}
                  >
                    {remaining}
                  </span>
                  <Input
                    type="number"
                    min="0"
                    max={remaining}
                    step="any"
                    disabled={remaining <= 0}
                    value={qtyInputs[l.id] ?? ''}
                    onChange={(e) =>
                      setQtyInputs((prev) => ({ ...prev, [l.id]: e.target.value }))
                    }
                    className="text-right"
                  />
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between rounded-lg bg-navy/5 px-4 py-3">
            <span className="text-sm font-semibold text-navy/70">Bill Total</span>
            <span className="text-lg font-bold text-navy tabular-nums">
              {formatCurrency(billTotal.toFixed(2))}
            </span>
          </div>
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function PurchaseOrdersPage() {
  // useFocusParam reads the URL (useSearchParams), which needs a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <PurchaseOrdersPageContent />
    </Suspense>
  );
}

function PurchaseOrdersPageContent() {
  const [pos, setPos] = useState<PurchaseOrder[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [initialVendorId, setInitialVendorId] = useState('');
  /** Remounts the form: Revert / Clear, and moving to another PO (Previous / Next). */
  const [formKey, setFormKey] = useState(0);
  const nav = useAdjacentTransactions(pos, editId, (o) => o.date, (o) => o.poNumber);
  const goTo = (o: PurchaseOrder) => {
    setEditId(o.id);
    setShowNew(true);
    setFormKey((k) => k + 1);
  };

  // Receive & Bill state
  const [billTarget, setBillTarget] = useState<PurchaseOrder | null>(null);

  // Close state: Close asks first (it stops all receiving and billing on the PO); Reopen undoes it.
  const [closingId, setClosingId] = useState<string | null>(null);
  const [closeTarget, setCloseTarget] = useState<PurchaseOrder | null>(null);
  const [reopeningId, setReopeningId] = useState<string | null>(null);
  // salesar: QB Edit > Void / Delete Purchase Order (Ctrl+D), with QB's confirmation. A PO
  // received or billed against can't be voided or deleted (the server says so too); a PO closed
  // by hand with nothing billed can.
  const canVoidDelete = useCanVoidDelete('purchase_order');
  const voidDelete = useVoidDelete('purchase_order', async (_what, id) => {
    if (editId === id) {
      setShowNew(false);
      setEditId(null);
    }
    await fetchData();
  });
  const poLocked = (po: PurchaseOrder) => po.status === 'partial' || !!po.convertedBillId;
  const voidDeleteTarget = (po: PurchaseOrder) => ({ id: po.id, number: docNo(po.refNumber, po.poNumber), status: po.status });

  const vendorMap = Object.fromEntries(vendors.map((v) => [v.id, v.displayName]));

  // prefsperms: Email the P.O. to the vendor (Preferences > Send Forms "Purchase Order" wording).
  const [emailTarget, setEmailTarget] = useState<PurchaseOrder | null>(null);
  const [emailTo, setEmailTo] = useState('');
  const [emailing, setEmailing] = useState(false);
  function openEmail(po: PurchaseOrder) {
    setEmailTarget(po);
    setEmailTo(vendors.find((v) => v.id === po.vendorId)?.email ?? '');
  }
  async function sendPoEmail() {
    if (!emailTarget) return;
    setEmailing(true);
    try {
      const r = await api.post<{ to: string }>(`/api/purchase-orders/${emailTarget.id}/email`, { to: emailTo.trim() || undefined });
      toast(`PO #${docNo(emailTarget.refNumber, emailTarget.poNumber)} emailed to ${r.to}.`, 'success');
      setEmailTarget(null);
    } catch (err) {
      toastError(err, 'Could not email the purchase order.');
    } finally {
      setEmailing(false);
    }
  }

  const fetchData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [poList, vendorList, accountList, itemRes] = await Promise.all([
        api.get<PurchaseOrder[]>('/api/purchase-orders'),
        api.get<Vendor[]>('/api/vendors'),
        api.get<Account[]>('/api/accounts'),
        api.get<{ items: Item[] }>('/api/items'),
      ]);
      setPos(poList);
      setVendors(vendorList);
      setAccounts(accountList);
      setItems(itemRes.items ?? []);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load purchase orders.';
      setLoadError(msg);
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Links such as the Inventory Center's item history (/purchase-orders?focus=<id>): highlight the
  // PO, and open it when it can still be edited.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  // Vendors > Create Purchase Orders opens a blank PO (pre-filling ?vendorId= from Vendor Center).
  useNewParam((params?: URLSearchParams) => {
    const vid = params?.get('vendorId') ?? (typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('vendorId') : null);
    setEditId(null);
    setInitialVendorId(vid ?? '');
    setShowNew(true);
  });
  useFocusParam(pos, loading, (po) => {
    setFocusedId(po.id);
    document.getElementById(`po-row-${po.id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (po.status === 'open' || po.status === 'partial') {
      setEditId(po.id);
      setShowNew(true);
    }
  });

  async function handleClose(po: PurchaseOrder) {
    setClosingId(po.id);
    try {
      await api.post(`/api/purchase-orders/${po.id}`, { action: 'close' });
      toast(`PO #${docNo(po.refNumber, po.poNumber)} closed.`, 'success');
      await fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to close purchase order.';
      toast(msg, 'danger');
    } finally {
      setClosingId(null);
      setCloseTarget(null);
    }
  }

  // A PO closed by hand by mistake goes back to open (or partly received) as its lines show.
  async function handleReopen(po: PurchaseOrder) {
    setReopeningId(po.id);
    try {
      await api.post(`/api/purchase-orders/${po.id}`, { action: 'reopen' });
      toast(`PO #${docNo(po.refNumber, po.poNumber)} reopened.`, 'success');
      await fetchData();
    } catch (err: unknown) {
      toastError(err, 'Could not reopen the purchase order.');
    } finally {
      setReopeningId(null);
    }
  }

  const visiblePos = useMemo(() => {
    const q = search.trim().toLowerCase();
    return pos.filter((po) => {
      if (statusFilter && po.status !== statusFilter) return false;
      if (!q) return true;
      const num = docNo(po.refNumber, po.poNumber).toLowerCase();
      const vendor = (vendorMap[po.vendorId] ?? '').toLowerCase();
      return num.includes(q) || vendor.includes(q) || (po.memo ?? '').toLowerCase().includes(q);
    });
  }, [pos, search, statusFilter, vendorMap]);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Purchase Orders"
        icon={ShoppingCart}
        action={
          <Button onClick={() => { setEditId(null); setInitialVendorId(''); setShowNew(true); }}>
            <Plus className="h-4 w-4" /> New PO
          </Button>
        }
      />

      {!loading && pos.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3" data-filter-form="">
          <SearchInput
            id="purchase-orders-search"
            aria-label="Search purchase orders"
            placeholder="Search by PO #, vendor, or memo…"
            value={search}
            onChange={setSearch}
          />
          <Select
            aria-label="Filter purchase orders by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="w-48 bg-white"
          >
            <option value="">All statuses ({pos.length})</option>
            <option value="open">Open</option>
            <option value="partial">Partially Billed</option>
            <option value="closed">Closed</option>
            <option value="void">Void</option>
          </Select>
          {(search || statusFilter) && (
            <span className="text-xs text-navy/50">
              Showing {visiblePos.length} of {pos.length}
            </span>
          )}
        </div>
      )}

      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-20 text-navy/40 text-sm">
            <Spinner className="h-4 w-4" /> Loading purchase orders…
          </div>
        ) : loadError && pos.length === 0 ? (
          <LoadFailed message={loadError} onRetry={() => void fetchData()} retrying={loading} />
        ) : pos.length === 0 ? (
          <EmptyState
            icon={ShoppingCart}
            title="No purchase orders yet"
            message="Create your first purchase order to start tracking what you've ordered from vendors."
            action={
              <Button onClick={() => { setEditId(null); setInitialVendorId(''); setShowNew(true); }}>
                <Plus className="h-4 w-4" /> New PO
              </Button>
            }
          />
        ) : visiblePos.length === 0 ? (
          <div className="py-12 text-center text-sm text-navy/50">
            No purchase orders match your filter.{' '}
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
                <Th>PO #</Th>
                <Th>Vendor</Th>
                <Th>Date</Th>
                <Th>Expected</Th>
                <Th numeric>Total</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </Tr>
            </thead>
            <tbody>
              {visiblePos.map((po) => (
                <Tr key={po.id} id={`po-row-${po.id}`} className={po.id === focusedId ? 'bg-electric/10' : undefined}>
                  <Td className="font-semibold text-navy">#{docNo(po.refNumber, po.poNumber)}</Td>
                  <Td>{vendorMap[po.vendorId] ?? '—'}</Td>
                  <Td className="text-navy/70">{po.date ? formatDate(po.date, 'MMM d, yyyy') : '—'}</Td>
                  <Td className="text-navy/70">
                    {po.expectedDate ? formatDate(po.expectedDate, 'MMM d, yyyy') : '—'}
                  </Td>
                  <Td numeric className="font-medium">
                    {formatCurrency(po.total)}
                  </Td>
                  <Td>
                    <Badge tone={statusTone(po.status)}>{statusLabel(po.status)}</Badge>
                  </Td>
                  <Td className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      {/* PDF download */}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => window.open(`/api/purchase-orders/${po.id}/pdf`, '_blank')}
                        title="Download PDF"
                      >
                        <Download className="h-3.5 w-3.5" /> PDF
                      </Button>
                      {po.status !== 'void' && (
                        <Button variant="ghost" size="sm" onClick={() => openEmail(po)} title="Email the purchase order to the vendor">
                          <Mail className="h-3.5 w-3.5" /> Email
                        </Button>
                      )}
                      {(po.status === 'open' || po.status === 'partial') && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setEditId(po.id);
                              setShowNew(true);
                            }}
                            title="Edit the purchase order"
                          >
                            <Pencil className="h-3.5 w-3.5" /> Edit
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setBillTarget(po)}
                            title="Receive items and create a bill"
                          >
                            <ArrowRight className="h-3.5 w-3.5" /> Receive &amp; Bill
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            loading={closingId === po.id}
                            onClick={() => setCloseTarget(po)}
                            title="Close the PO — no further billing"
                          >
                            <CheckSquare className="h-3.5 w-3.5" /> Close
                          </Button>
                        </>
                      )}
                      {po.status === 'closed' && po.closedManually && (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={reopeningId === po.id}
                          onClick={() => void handleReopen(po)}
                          title="Reopen the PO so it can be received and billed again"
                        >
                          <RotateCcw className="h-3.5 w-3.5" /> Reopen
                        </Button>
                      )}
                      {po.status === 'closed' && po.convertedBillId && (
                        <Link
                          href={`/bills?focus=${po.convertedBillId}`}
                          className="px-2 py-1 text-xs font-semibold text-electric hover:underline"
                          title="Open the linked bill"
                        >
                          View Bill
                        </Link>
                      )}
                      {!poLocked(po) && (
                        <VoidDeleteButtons
                          compact
                          target={voidDeleteTarget(po)}
                          allowed={canVoidDelete}
                          canVoid={po.status !== 'void'}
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
      {pos.length > 0 && !loading && (
        <div className="mt-4 flex gap-6 text-sm text-navy/50">
          <span>
            {pos.length} purchase order{pos.length !== 1 ? 's' : ''}
          </span>
          <span>
            Open:{' '}
            <span className="font-semibold text-navy/70">
              {pos.filter((p) => p.status === 'open').length}
            </span>
          </span>
          <span>
            Partially billed:{' '}
            <span className="font-semibold text-navy/70">
              {pos.filter((p) => p.status === 'partial').length}
            </span>
          </span>
          <span>
            Open value:{' '}
            <span className="font-semibold text-navy/70">
              {formatCurrency(
                pos
                  .filter((p) => p.status === 'open' || p.status === 'partial')
                  .reduce((s, p) => s + Number(p.total), 0)
                  .toFixed(2),
              )}
            </span>
          </span>
        </div>
      )}

      <NewPoModal
        key={formKey}
        open={showNew}
        nav={
          <TransactionNav
            sourceRef={null}
            onPrevious={nav.prev ? () => goTo(nav.prev!) : null}
            onNext={nav.next ? () => goTo(nav.next!) : null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`${formKey}:${editId ?? 'new'}`}
          />
        }
        onClose={() => {
          setShowNew(false);
          setEditId(null);
          setInitialVendorId('');
        }}
        vendors={vendors}
        onVendorAdded={(v) => setVendors((prev) => (prev.some((x) => x.id === v.id) ? prev : [...prev, v]))}
        accounts={accounts}
        items={items}
        onCreated={fetchData}
        editId={editId}
        initialVendorId={initialVendorId}
        footerExtra={(() => {
          const po = editId ? pos.find((p) => p.id === editId) : null;
          return po && !poLocked(po) ? (
            <VoidDeleteButtons target={voidDeleteTarget(po)} allowed={canVoidDelete} canVoid={po.status !== 'void'} request={voidDelete.request} />
          ) : null;
        })()}
      />

      <ReceiveBillModal
        po={billTarget}
        onClose={() => setBillTarget(null)}
        onBilled={fetchData}
        accounts={accounts}
        items={items}
      />

      <Modal
        open={!!emailTarget}
        onClose={() => setEmailTarget(null)}
        title={`Email PO #${docNo(emailTarget?.refNumber, emailTarget?.poNumber ?? '')}`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEmailTarget(null)}>
              Cancel
            </Button>
            <Button onClick={() => void sendPoEmail()} loading={emailing} disabled={!emailTo.trim()}>
              <Mail className="h-4 w-4" aria-hidden="true" /> Send
            </Button>
          </>
        }
      >
        <div className="max-w-sm">
          <Label htmlFor="po-email-to">Send to</Label>
          <Input id="po-email-to" type="email" value={emailTo} onChange={(e) => setEmailTo(e.target.value)} placeholder="vendor@example.com" />
        </div>
        <p className="mt-3 text-xs text-navy/50">
          The purchase order is attached as a PDF. The subject and message come from Preferences &gt; Send Forms
          (Purchase Order).
        </p>
      </Modal>

      <ConfirmDialog
        open={!!closeTarget}
        title={`Close PO #${docNo(closeTarget?.refNumber, closeTarget?.poNumber ?? '')}?`}
        message="Nothing more can be received or billed against it, and whatever is still open on it is left unbilled. You can reopen it later from this list."
        confirmLabel="Close PO"
        loading={!!closeTarget && closingId === closeTarget.id}
        onConfirm={() => {
          if (closeTarget) void handleClose(closeTarget);
        }}
        onClose={() => setCloseTarget(null)}
      />

      {voidDelete.dialog}
    </main>
  );
}
