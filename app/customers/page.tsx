'use client';

import { Fragment, Suspense, useEffect, useMemo, useState } from 'react';
import { MAIL_LINK_PROPS } from '@/lib/mailLink';
import { Users, Pencil, UserX, UserCheck, Plus, Download, ListPlus, PlusCircle, MinusCircle, Briefcase } from 'lucide-react';
import {
  AmountInput,
  Button,
  Card,
  ConfirmDialog,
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
  toast,
} from '@/components/ui';
import { quickReportHref } from '@/lib/shortcuts';
import { listItemPrefill } from '@/lib/keyboardTargets';
import { api, ApiError } from '@/lib/client';
// wave2 prefs: default terms from Preferences + attachments on the record
import { usePreferences } from '@/lib/usePreferences';
import AttachmentPanel from '@/components/AttachmentPanel';
import { formatCurrency } from '@/lib/money';
import { HIDDEN_BALANCE_TITLE } from '@/lib/permissions/balances';
import { useFocusParam } from '@/lib/useFocusParam';
import { EntityNotes } from '@/components/lists/EntityNotes';
import { Help } from '@/components/Help';
import Link from 'next/link';
import { ShipToEditor, shipToRowsFrom, shipToRowsPayload, type ShipToRow } from '@/components/sales/ShipToEditor';
import CenterDetail, { CENTER_ROW_ATTR, type CenterJob, useCenterLayout, useCenterSelection } from '@/components/lists/CenterDetail';
import LoadFailed from '@/components/LoadFailed';
import type { ShipToAddress } from '@/lib/shipTo';
import { todayISO } from '@/lib/dates';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Customer {
  id: string;
  displayName: string;
  companyName: string | null;
  email: string | null;
  phone: string | null;
  balance: string;
  /** Own balance plus sub-customers and jobs (QB "Balance Total"), from the A/R ledger. */
  balanceTotal?: string;
  isActive: boolean;
  terms: string | null;
  notes: string | null;
  customFields?: Record<string, string> | null;
  termsId?: string | null;
  salesTaxCodeId?: string | null;
  resaleNumber?: string | null;
  taxExemptionReason?: string | null;
  /** Default sales tax item (QB "Tax Item"). */
  taxRateId?: string | null;
  /** B12: price level used on this customer's sales forms. */
  priceLevelId?: string | null;
  shipToAddresses?: ShipToAddress[] | null;
  /** B4: Customer Type list entry. */
  customerTypeId?: string | null;
  /** Bill To: the address printed on invoices and statements. */
  billingAddress?: Partial<Record<BillPart, string>> | null;
  /** Invoices that would take the balance over it ask before saving; null = no limit. */
  creditLimit?: string | null;
}

/** The parts of a Bill To address (lib/validation/customers.ts customerAddressSchema). */
const BILL_PARTS = ['line1', 'line2', 'city', 'state', 'zip', 'country'] as const;
type BillPart = (typeof BILL_PARTS)[number];
/** Form field of each Bill To part. */
const BILL_FIELD: Record<BillPart, 'billLine1' | 'billLine2' | 'billCity' | 'billState' | 'billZip' | 'billCountry'> = {
  line1: 'billLine1',
  line2: 'billLine2',
  city: 'billCity',
  state: 'billState',
  zip: 'billZip',
  country: 'billCountry',
};

/** The Bill To typed on the form as the API takes it: only the parts with text, null when none. */
function billingAddressOf(form: CustomerFormState): Partial<Record<BillPart, string>> | null {
  const out: Partial<Record<BillPart, string>> = {};
  for (const p of BILL_PARTS) {
    const v = form[BILL_FIELD[p]].trim();
    if (v) out[p] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** True when two Bill To addresses have the same text in every part (blank = missing). */
function sameBillTo(a: Customer['billingAddress'], b: Customer['billingAddress']): boolean {
  return BILL_PARTS.every((p) => (a?.[p] ?? '').trim() === (b?.[p] ?? '').trim());
}

/** B4: Customer Type list entry (GET /api/type-lists/customer). */
interface TypeOption {
  id: string;
  name: string;
  parentId: string | null;
  isActive: boolean;
}

/** "Parent:Child" name of a type list entry. */
function typeFullName(t: TypeOption, all: TypeOption[]): string {
  const path: string[] = [];
  const seen = new Set<string>();
  for (let cur: TypeOption | undefined = t; cur && !seen.has(cur.id); cur = cur.parentId ? all.find((x) => x.id === cur!.parentId) : undefined) {
    seen.add(cur.id);
    path.unshift(cur.name);
  }
  return path.join(':');
}

/** Price levels from Advanced Pricing (GET /api/pricing/levels). */
interface PriceLevelOption {
  id: string;
  name: string;
  type: string;
  percent: string;
  isActive: boolean;
}

/** Plain-language summary of a price level, e.g. "10% off" / "5% more" / "custom item prices". */
function priceLevelSummary(l: PriceLevelOption): string {
  if (l.type === 'per_item') return 'custom item prices';
  const pct = Number(l.percent);
  if (!pct) return 'same as base price';
  return pct < 0 ? `${Math.abs(pct)}% off` : `${pct}% more`;
}

interface TaxRateOption {
  id: string;
  name: string;
  rate: string;
}

/** Terms / Sales Tax Code list entries (wave-2 lists). */
interface ListOption {
  id: string;
  name?: string;
  code?: string;
  description?: string | null;
  taxable?: boolean;
  isActive: boolean;
}

/** Custom-field definitions map from GET /api/custom-fields. */
interface CustomFieldDefs {
  customer: Array<{ name: string }>;
  vendor: Array<{ name: string }>;
  item: Array<{ name: string }>;
  invoice: Array<{ name: string }>;
}

const MAX_CUSTOM_FIELDS = 7;

interface CustomerFormState {
  displayName: string;
  companyName: string;
  email: string;
  phone: string;
  terms: string;
  termsId: string;
  salesTaxCodeId: string;
  resaleNumber: string;
  taxExemptionReason: string;
  taxRateId: string;
  priceLevelId: string;
  notes: string;
  customerTypeId: string;
  /** Bill To address, one field per part. */
  billLine1: string;
  billLine2: string;
  billCity: string;
  billState: string;
  billZip: string;
  billCountry: string;
  /** Blank = no credit limit. */
  creditLimit: string;
  /** New customer only (QB "Opening Balance ... as of"). */
  openingBalance: string;
  openingBalanceDate: string;
}

const EMPTY_FORM: CustomerFormState = {
  displayName: '',
  companyName: '',
  email: '',
  phone: '',
  terms: 'net_30',
  termsId: '',
  salesTaxCodeId: '',
  resaleNumber: '',
  taxExemptionReason: '',
  taxRateId: '',
  priceLevelId: '',
  notes: '',
  customerTypeId: '',
  billLine1: '',
  billLine2: '',
  billCity: '',
  billState: '',
  billZip: '',
  billCountry: '',
  creditLimit: '',
  openingBalance: '',
  openingBalanceDate: '',
};

function termsLabelFor(val: string | null) {
  return TERMS_OPTIONS.find((o) => o.value === val)?.label ?? val ?? '-';
}

const TERMS_OPTIONS = [
  { value: 'net_15', label: 'Net 15' },
  { value: 'net_30', label: 'Net 30' },
  { value: 'net_60', label: 'Net 60' },
  { value: 'net_90', label: 'Net 90' },
  { value: 'due_on_receipt', label: 'Due on Receipt' },
];

// ---------------------------------------------------------------------------
// Customer form (shared by add + edit modal)
// ---------------------------------------------------------------------------

function CustomerForm({
  form,
  onChange,
  customFieldNames,
  customValues,
  onCustomChange,
  termsList,
  taxCodes,
  taxRates,
  priceLevels,
  shipTos,
  onShipTosChange,
  customerTypes,
  isNew = false,
}: {
  form: CustomerFormState;
  onChange: (field: keyof CustomerFormState, value: string) => void;
  /** B4: the Customer Type list. */
  customerTypes: TypeOption[];
  /** New Customer: shows QB's "Opening Balance ... as of". */
  isNew?: boolean;
  /** null = price levels could not be loaded (no access): the field is hidden. */
  priceLevels: PriceLevelOption[] | null;
  termsList: ListOption[];
  taxCodes: ListOption[];
  taxRates: TaxRateOption[];
  shipTos: ShipToRow[];
  onShipTosChange: (rows: ShipToRow[]) => void;
  /** Company-defined custom field names for customers (may be empty). */
  customFieldNames: string[];
  customValues: Record<string, string>;
  onCustomChange: (name: string, value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <div>
        <Label htmlFor="displayName">Display Name *</Label>
        <Input
          id="displayName"
          placeholder="e.g. Acme Corp"
          value={form.displayName}
          onChange={(e) => onChange('displayName', e.target.value)}
          required
          autoFocus
        />
      </div>
      <div>
        <Label htmlFor="companyName">Company Name</Label>
        <Input
          id="companyName"
          placeholder="e.g. Acme Corporation Ltd."
          value={form.companyName}
          onChange={(e) => onChange('companyName', e.target.value)}
        />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            type="email"
            placeholder="billing@example.com"
            value={form.email}
            onChange={(e) => onChange('email', e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="phone">Phone</Label>
          <Input
            id="phone"
            type="tel"
            placeholder="(555) 123-4567"
            value={form.phone}
            onChange={(e) => onChange('phone', e.target.value)}
          />
        </div>
      </div>
      {isNew && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="openingBalance">Opening balance</Label>
            <AmountInput
              id="openingBalance"
              placeholder="0.00"
              value={form.openingBalance}
              onChange={(e) => onChange('openingBalance', e.target.value)}
              onValueCommit={(v) => onChange('openingBalance', v)}
            />
          </div>
          <div>
            <Label htmlFor="openingBalanceDate">as of</Label>
            <DateInput
              id="openingBalanceDate"
              value={form.openingBalanceDate}
              onChange={(e) => onChange('openingBalanceDate', e.target.value)}
            />
          </div>
          <p className="col-span-2 -mt-2 text-xs text-navy/50">
            What this customer owes you on that date. It is recorded as an invoice to the customer (on
            Uncategorized Income), so it shows in their balance and on A/R aging. Leave blank for none.
          </p>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="terms">Payment Terms</Label>
          <Select id="terms" value={form.termsId} onChange={(e) => onChange('termsId', e.target.value)}>
            <option value="">{form.terms && !form.termsId ? `${termsLabelFor(form.terms)} (old setting)` : '—'}</option>
            {termsList
              .filter((t) => t.isActive || t.id === form.termsId)
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
          </Select>
          <p className="mt-1 text-xs text-navy/50">
            Edit the choices on the <Link href="/lists?list=terms" className="text-electric hover:underline">Terms list</Link>.
          </p>
        </div>
        <div>
          <Label htmlFor="taxCode">
            Sales tax code <Help term="sales-tax" />
          </Label>
          <Select id="taxCode" value={form.salesTaxCodeId} onChange={(e) => onChange('salesTaxCodeId', e.target.value)}>
            <option value="">—</option>
            {taxCodes
              .filter((t) => t.isActive || t.id === form.salesTaxCodeId)
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.code} — {t.taxable ? 'taxable' : 'not taxable'}
                </option>
              ))}
          </Select>
        </div>
      </div>
      <div>
        <Label htmlFor="creditLimit">Credit limit</Label>
        <AmountInput
          id="creditLimit"
          placeholder="No limit"
          value={form.creditLimit}
          onChange={(e) => onChange('creditLimit', e.target.value)}
          onValueCommit={(v) => onChange('creditLimit', v)}
        />
        <p className="mt-1 text-xs text-navy/50">
          An invoice that would take this customer&apos;s balance over the limit asks before it is saved. Leave blank
          for no limit.
        </p>
      </div>
      <div>
        <Label htmlFor="taxItem">Tax item</Label>
        <Select id="taxItem" value={form.taxRateId} onChange={(e) => onChange('taxRateId', e.target.value)}>
          <option value="">—</option>
          {taxRates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({(parseFloat(t.rate) * 100).toFixed(2)}%)
            </option>
          ))}
        </Select>
        <p className="mt-1 text-xs text-navy/50">New invoices and other sales forms for this customer use this tax.</p>
      </div>
      <div>
        <Label htmlFor="customerType">Customer type</Label>
        <Select id="customerType" value={form.customerTypeId} onChange={(e) => onChange('customerTypeId', e.target.value)}>
          <option value="">—</option>
          {customerTypes
            .filter((t) => t.isActive || t.id === form.customerTypeId)
            .map((t) => ({ t, name: typeFullName(t, customerTypes) }))
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(({ t, name }) => (
              <option key={t.id} value={t.id}>
                {name}
                {t.isActive ? '' : ' — inactive'}
              </option>
            ))}
        </Select>
        <p className="mt-1 text-xs text-navy/50">
          Groups customers (Retail, Wholesale…) for report filters and price rules. Edit the choices on the{' '}
          <Link href="/lists?list=customer-types" className="text-electric hover:underline">Customer Types list</Link>.
        </p>
      </div>
      {priceLevels && (
        <div>
          <Label htmlFor="priceLevel">Price level</Label>
          <Select id="priceLevel" value={form.priceLevelId} onChange={(e) => onChange('priceLevelId', e.target.value)}>
            <option value="">— Regular prices —</option>
            {priceLevels
              .filter((l) => l.isActive || l.id === form.priceLevelId)
              .map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name} ({priceLevelSummary(l)}){l.isActive ? '' : ' — inactive'}
                </option>
              ))}
          </Select>
          <p className="mt-1 text-xs text-navy/50">
            Invoices, sales receipts, estimates, sales orders and credit memos for this customer use these prices.
            Set up levels in{' '}
            <Link href="/advanced-pricing" className="text-electric hover:underline">
              Advanced Pricing
            </Link>
            .
          </p>
        </div>
      )}
      {form.salesTaxCodeId && taxCodes.find((t) => t.id === form.salesTaxCodeId)?.taxable === false && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="resaleNumber">Resale certificate no.</Label>
            <Input id="resaleNumber" maxLength={50} value={form.resaleNumber} onChange={(e) => onChange('resaleNumber', e.target.value)} />
          </div>
          <div>
            <Label htmlFor="exemptReason">Why is this customer not taxed?</Label>
            <Input
              id="exemptReason"
              maxLength={100}
              placeholder="e.g. Reseller, Non-profit"
              value={form.taxExemptionReason}
              onChange={(e) => onChange('taxExemptionReason', e.target.value)}
            />
          </div>
        </div>
      )}
      <div className="border-t border-slate-100 pt-4">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-navy/50">Bill To address</p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-6">
          <Input id="billLine1" className="sm:col-span-3" placeholder="Street" aria-label="Bill To street" value={form.billLine1} onChange={(e) => onChange('billLine1', e.target.value)} />
          <Input id="billLine2" className="sm:col-span-3" placeholder="Suite / line 2" aria-label="Bill To line 2" value={form.billLine2} onChange={(e) => onChange('billLine2', e.target.value)} />
          <Input id="billCity" className="sm:col-span-2" placeholder="City" aria-label="Bill To city" value={form.billCity} onChange={(e) => onChange('billCity', e.target.value)} />
          <Input id="billState" className="sm:col-span-1" placeholder="State" aria-label="Bill To state" value={form.billState} onChange={(e) => onChange('billState', e.target.value)} />
          <Input id="billZip" className="sm:col-span-1" placeholder="ZIP" aria-label="Bill To ZIP" value={form.billZip} onChange={(e) => onChange('billZip', e.target.value)} />
          <Input id="billCountry" className="sm:col-span-2" placeholder="Country" aria-label="Bill To country" value={form.billCountry} onChange={(e) => onChange('billCountry', e.target.value)} />
        </div>
        <p className="mt-1 text-xs text-navy/50">Printed as the Bill To on this customer&apos;s invoices, estimates and other sales forms.</p>
      </div>
      <ShipToEditor rows={shipTos} onChange={onShipTosChange} />
      <div>
        <Label htmlFor="notes">Notes</Label>
        <textarea
          id="notes"
          rows={3}
          placeholder="Internal notes about this customer..."
          value={form.notes}
          onChange={(e) => onChange('notes', e.target.value)}
          className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-navy outline-none focus:border-electric focus:ring-2 focus:ring-electric/30 placeholder:text-navy/30 resize-none"
        />
      </div>

      {customFieldNames.length > 0 && (
        <div className="border-t border-slate-100 pt-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-navy/50 mb-3">
            Custom Fields
          </p>
          <div className="grid grid-cols-2 gap-3">
            {customFieldNames.map((name) => (
              <div key={name}>
                <Label htmlFor={`cf-${name}`}>{name}</Label>
                <Input
                  id={`cf-${name}`}
                  value={customValues[name] ?? ''}
                  onChange={(e) => onCustomChange(name, e.target.value)}
                />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Define Custom Fields modal (QB "Define Fields" — customer list)
// ---------------------------------------------------------------------------

function DefineFieldsModal({
  open,
  onClose,
  initialNames,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  initialNames: string[];
  onSaved: (names: string[]) => void;
}) {
  const [names, setNames] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setNames(initialNames.length > 0 ? [...initialNames] : ['']);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function handleSave() {
    const cleaned = names.map((n) => n.trim()).filter(Boolean);
    const lower = cleaned.map((n) => n.toLowerCase());
    if (new Set(lower).size !== lower.length) {
      toast('Custom field names must be unique.', 'danger');
      return;
    }
    setSaving(true);
    try {
      const defs = await api.patch<CustomFieldDefs>('/api/custom-fields', {
        customer: cleaned.map((name) => ({ name })),
      });
      toast('Custom fields updated.', 'success');
      onSaved(defs.customer.map((d) => d.name));
      onClose();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to save custom fields', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Define Custom Fields (Customers)"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={handleSave} loading={saving}>Save Fields</Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-navy/70">
          Define up to {MAX_CUSTOM_FIELDS} custom fields for customers (e.g. Account Rep,
          Region, Referral Source). They appear on the customer form and as optional list
          columns. Removing a name hides the field; stored values are kept.
        </p>
        {names.map((name, idx) => (
          <div key={idx} className="flex items-center gap-2">
            <Input
              placeholder={`Field ${idx + 1} name`}
              value={name}
              maxLength={31}
              onChange={(e) =>
                setNames((prev) => prev.map((n, i) => (i === idx ? e.target.value : n)))
              }
            />
            <button
              type="button"
              onClick={() => setNames((prev) => prev.filter((_, i) => i !== idx))}
              disabled={names.length === 1}
              className="text-navy/30 hover:text-red-500 disabled:opacity-20 transition-colors"
              aria-label="Remove field"
            >
              <MinusCircle className="h-4 w-4" />
            </button>
          </div>
        ))}
        {names.length < MAX_CUSTOM_FIELDS && (
          <button
            type="button"
            onClick={() => setNames((prev) => [...prev, ''])}
            className="text-electric hover:text-electric/80 flex items-center gap-1 text-sm font-medium"
          >
            <PlusCircle className="h-4 w-4" /> Add field
          </button>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

function CustomersPageContent() {
  const prefs = usePreferences();
  const [customers, setCustomers] = useState<Customer[]>([]);
  /** QuickBooks' Customer:Job list: each customer's jobs, shown indented under it. */
  const [custJobs, setCustJobs] = useState<Array<{ id: string; name: string; customerId: string | null; status?: string; isActive?: boolean }>>([]);
  /** Customers > Add Job: the customer the new job is for. */
  const [jobFor, setJobFor] = useState<Customer | null>(null);
  const [jobName, setJobName] = useState('');
  const [jobSaving, setJobSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [includeInactive, setIncludeInactive] = useState(false);

  // Custom fields (definitions + per-modal values)
  const [customFieldNames, setCustomFieldNames] = useState<string[]>([]);
  const [showCustomCols, setShowCustomCols] = useState(false);
  const [defineOpen, setDefineOpen] = useState(false);

  // Add modal
  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState<CustomerFormState>(EMPTY_FORM);
  const [addCustom, setAddCustom] = useState<Record<string, string>>({});
  const [addSaving, setAddSaving] = useState(false);

  // Edit modal
  const [editOpen, setEditOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<Customer | null>(null);
  const [editForm, setEditForm] = useState<CustomerFormState>(EMPTY_FORM);
  const [editCustom, setEditCustom] = useState<Record<string, string>>({});
  const [editSaving, setEditSaving] = useState(false);

  // Terms + Sales Tax Code lists (wave-2 lists)
  const [termsList, setTermsList] = useState<ListOption[]>([]);
  const [taxCodes, setTaxCodes] = useState<ListOption[]>([]);
  const [taxRates, setTaxRates] = useState<TaxRateOption[]>([]);
  const [priceLevels, setPriceLevels] = useState<PriceLevelOption[] | null>(null);
  const [addShipTos, setAddShipTos] = useState<ShipToRow[]>([]);
  const [editShipTos, setEditShipTos] = useState<ShipToRow[]>([]);
  const [customerTypes, setCustomerTypes] = useState<TypeOption[]>([]);
  /** The type list loaded: only then does an edit send the type (never clear it unseen). */
  const [customerTypesLoaded, setCustomerTypesLoaded] = useState(false);
  useEffect(() => {
    api
      .get<TaxRateOption[]>('/api/tax-rates')
      .then((d) => setTaxRates(Array.isArray(d) ? d : []))
      .catch(() => {});
    // B4: Customer Type list (non-fatal: the picker is just empty).
    api
      .get<{ types: TypeOption[] }>('/api/type-lists/customer')
      .then((d) => {
        setCustomerTypes(Array.isArray(d.types) ? d.types : []);
        setCustomerTypesLoaded(true);
      })
      .catch(() => {});
    // B12: price levels (hidden when the user cannot read Advanced Pricing).
    api
      .get<{ levels: PriceLevelOption[] }>('/api/pricing/levels')
      .then((d) => setPriceLevels(Array.isArray(d.levels) ? d.levels : []))
      .catch(() => setPriceLevels(null));
    api
      .get<{ entries: ListOption[] }>('/api/lists/terms?includeInactive=true')
      .then((d) => setTermsList(d.entries))
      .catch(() => {});
    api
      .get<{ entries: ListOption[] }>('/api/lists/sales-tax-codes?includeInactive=true')
      .then((d) => setTaxCodes(d.entries))
      .catch(() => {});
  }, []);

  // Deactivate confirm modal
  const [deactivateTarget, setDeactivateTarget] = useState<Customer | null>(null);
  const [deactivating, setDeactivating] = useState(false);

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------

  async function fetchCustomers() {
    setLoading(true);
    setLoadError(null);
    try {
      // Balances come from the A/R ledger (the stored customers.balance column is not kept up to date).
      const url = includeInactive
        ? '/api/customers?includeInactive=true&withBalances=true'
        : '/api/customers?withBalances=true';
      const data = await api.get<Customer[]>(url);
      setCustomers(data);
      // Jobs need Jobs access; without it the list simply shows customers.
      api.get<typeof custJobs>('/api/jobs').then(setCustJobs, () => setCustJobs([]));
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to load customers';
      setLoadError(msg);
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchCustomers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [includeInactive]);

  // Load company-defined custom fields for customers (once).
  useEffect(() => {
    api
      .get<CustomFieldDefs>('/api/custom-fields')
      .then((defs) => setCustomFieldNames(defs.customer.map((d) => d.name)))
      .catch(() => {
        /* non-fatal — page works without custom fields */
      });
  }, []);

  /** Persist custom-field values for a customer (no-op when none defined). */
  async function saveCustomValues(
    customerId: string,
    values: Record<string, string>,
    opts?: { includeEmpty?: boolean },
  ) {
    if (customFieldNames.length === 0) return;
    const payload: Record<string, string> = {};
    for (const name of customFieldNames) {
      const v = (values[name] ?? '').trim();
      if (v !== '' || opts?.includeEmpty) payload[name] = v;
    }
    if (Object.keys(payload).length === 0) return;
    await api.post('/api/custom-fields/values', {
      entity: 'customer',
      id: customerId,
      values: payload,
    });
  }

  // ---------------------------------------------------------------------------
  // Add customer
  // ---------------------------------------------------------------------------

  function openAddModal() {
    // Preferences > Sales & Customers: default terms for new customers.
    setAddForm({ ...EMPTY_FORM, terms: prefs.company.defaultCustomerTerms, openingBalanceDate: todayISO() });
    setAddShipTos([]);
    setAddCustom({});
    setAddOpen(true);
  }

  function updateAddForm(field: keyof CustomerFormState, value: string) {
    setAddForm((prev) => ({ ...prev, [field]: value }));
  }

  async function handleAdd() {
    if (!addForm.displayName.trim()) {
      toast('Display name is required', 'danger');
      return;
    }
    setAddSaving(true);
    try {
      const created = await api.post<Customer>('/api/customers', {
        displayName: addForm.displayName.trim(),
        companyName: addForm.companyName.trim() || undefined,
        email: addForm.email.trim() || undefined,
        phone: addForm.phone.trim() || undefined,
        termsId: addForm.termsId || undefined,
        salesTaxCodeId: addForm.salesTaxCodeId || undefined,
        resaleNumber: addForm.resaleNumber.trim() || undefined,
        taxExemptionReason: addForm.taxExemptionReason.trim() || undefined,
        taxRateId: addForm.taxRateId || undefined,
        priceLevelId: addForm.priceLevelId || undefined,
        customerTypeId: addForm.customerTypeId || undefined,
        billingAddress: billingAddressOf(addForm) ?? undefined,
        creditLimit: addForm.creditLimit.trim() || undefined,
        shipToAddresses: shipToRowsPayload(addShipTos),
        notes: addForm.notes.trim() || undefined,
        // QB "Opening Balance ... as of": recorded as an invoice in the same save.
        openingBalance: addForm.openingBalance.trim() || undefined,
        openingBalanceDate: addForm.openingBalance.trim() ? addForm.openingBalanceDate || undefined : undefined,
      });
      try {
        await saveCustomValues(created.id, addCustom);
      } catch (cfErr) {
        toast(
          cfErr instanceof ApiError
            ? `Customer created, but custom fields failed: ${cfErr.message}`
            : 'Customer created, but custom fields failed to save',
          'danger',
        );
      }
      const ob = (created as Customer & { openingBalanceDoc?: { kind: string } }).openingBalanceDoc;
      toast(
        ob
          ? `Customer created. The opening balance is recorded as ${ob.kind === 'invoice' ? 'an invoice' : 'a credit memo'}.`
          : 'Customer created',
        'success',
      );
      setAddOpen(false);
      await fetchCustomers();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to create customer', 'danger');
    } finally {
      setAddSaving(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Edit customer
  // ---------------------------------------------------------------------------

  function openEditModal(customer: Customer) {
    setEditTarget(customer);
    setEditForm({
      displayName: customer.displayName,
      companyName: customer.companyName ?? '',
      email: customer.email ?? '',
      phone: customer.phone ?? '',
      terms: customer.terms ?? '',
      termsId: customer.termsId ?? '',
      salesTaxCodeId: customer.salesTaxCodeId ?? '',
      resaleNumber: customer.resaleNumber ?? '',
      taxExemptionReason: customer.taxExemptionReason ?? '',
      taxRateId: customer.taxRateId ?? '',
      priceLevelId: customer.priceLevelId ?? '',
      notes: customer.notes ?? '',
      customerTypeId: customer.customerTypeId ?? '',
      billLine1: customer.billingAddress?.line1 ?? '',
      billLine2: customer.billingAddress?.line2 ?? '',
      billCity: customer.billingAddress?.city ?? '',
      billState: customer.billingAddress?.state ?? '',
      billZip: customer.billingAddress?.zip ?? '',
      billCountry: customer.billingAddress?.country ?? '',
      creditLimit: customer.creditLimit ?? '',
      openingBalance: '',
      openingBalanceDate: '',
    });
    setEditShipTos(shipToRowsFrom(customer.shipToAddresses));
    setEditCustom({ ...(customer.customFields ?? {}) });
    setEditOpen(true);
  }

  // Auto-open the edit modal when arriving via global search (?focus=<id>)
  useFocusParam(customers, loading, openEditModal);

  function updateEditForm(field: keyof CustomerFormState, value: string) {
    setEditForm((prev) => ({ ...prev, [field]: value }));
  }

  async function handleEdit() {
    if (!editTarget) return;
    if (!editForm.displayName.trim()) {
      toast('Display name is required', 'danger');
      return;
    }
    setEditSaving(true);
    try {
      await api.patch(`/api/customers/${editTarget.id}`, {
        displayName: editForm.displayName.trim(),
        companyName: editForm.companyName.trim() || null,
        email: editForm.email.trim() || null,
        phone: editForm.phone.trim() || null,
        // Terms change when a Terms list entry is picked. Choosing "—" on a customer who had a
        // list entry removes the terms (both sent as null); the blank choice of a customer with
        // only an older setting ("Net 30 (old setting)") still keeps it.
        ...(editForm.termsId ? { termsId: editForm.termsId } : editTarget.termsId ? { termsId: null, terms: null } : {}),
        salesTaxCodeId: editForm.salesTaxCodeId || null,
        resaleNumber: editForm.resaleNumber.trim() || null,
        taxExemptionReason: editForm.taxExemptionReason.trim() || null,
        taxRateId: editForm.taxRateId || null,
        // Only when the levels loaded, so a user without Advanced Pricing access never clears it.
        ...(priceLevels ? { priceLevelId: editForm.priceLevelId || null } : {}),
        ...(customerTypesLoaded ? { customerTypeId: editForm.customerTypeId || null } : {}),
        // Bill To and credit limit go only when changed here, so an address an import stored
        // is left exactly as it is by a save that did not touch it. Emptied means removed (null).
        ...(sameBillTo(billingAddressOf(editForm), editTarget.billingAddress) ? {} : { billingAddress: billingAddressOf(editForm) }),
        ...(editForm.creditLimit.trim() === (editTarget.creditLimit ?? '') ? {} : { creditLimit: editForm.creditLimit.trim() || null }),
        shipToAddresses: shipToRowsPayload(editShipTos),
        notes: editForm.notes.trim() || null,
      });
      try {
        // includeEmpty so cleared fields are removed from the stored map.
        await saveCustomValues(editTarget.id, editCustom, { includeEmpty: true });
      } catch (cfErr) {
        toast(
          cfErr instanceof ApiError
            ? `Customer updated, but custom fields failed: ${cfErr.message}`
            : 'Customer updated, but custom fields failed to save',
          'danger',
        );
      }
      toast('Customer updated', 'success');
      setEditOpen(false);
      setEditTarget(null);
      await fetchCustomers();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to update customer', 'danger');
    } finally {
      setEditSaving(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Deactivate customer
  // ---------------------------------------------------------------------------

  async function handleDeactivate() {
    if (!deactivateTarget) return;
    setDeactivating(true);
    try {
      await api.del(`/api/customers/${deactivateTarget.id}`);
      toast(`${deactivateTarget.displayName} deactivated`, 'success');
      setDeactivateTarget(null);
      await fetchCustomers();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to deactivate customer', 'danger');
    } finally {
      setDeactivating(false);
    }
  }

  /** Make an inactive customer active again (shown on the rows of "Show inactive"). */
  async function handleMakeActive(c: Customer) {
    try {
      await api.patch(`/api/customers/${c.id}`, { isActive: true });
      toast(`${c.displayName} is active again`, 'success');
      await fetchCustomers();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not make the customer active', 'danger');
    }
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const termsLabel = (c: Customer) =>
    (c.termsId ? termsList.find((t) => t.id === c.termsId)?.name : undefined) ?? termsLabelFor(c.terms);

  const [search, setSearch] = useState('');
  const [balanceView, setBalanceView] = useState<'all' | 'open'>('all');
  const visibleCustomers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return customers.filter((c) => {
      if (balanceView === 'open' && Number(c.balanceTotal ?? c.balance ?? 0) === 0) return false;
      if (!q) return true;
      return (
        c.displayName.toLowerCase().includes(q) ||
        (c.companyName ?? '').toLowerCase().includes(q) ||
        (c.email ?? '').toLowerCase().includes(q) ||
        (c.phone ?? '').toLowerCase().includes(q)
      );
    });
  }, [customers, search, balanceView]);

  const visibleJobsByCustomer = useMemo(() => {
    const map = new Map<string, typeof custJobs>();
    for (const j of custJobs) {
      if (!j.customerId) continue;
      if (!includeInactive && j.isActive === false) continue;
      const arr = map.get(j.customerId) ?? [];
      arr.push(j);
      map.set(j.customerId, arr);
    }
    return map;
  }, [custJobs, includeInactive]);

  const allCenterIds = useMemo(() => {
    const ids: string[] = [];
    for (const c of visibleCustomers) {
      ids.push(c.id);
      for (const j of visibleJobsByCustomer.get(c.id) ?? []) {
        ids.push(`job:${j.id}`);
      }
    }
    return ids;
  }, [visibleCustomers, visibleJobsByCustomer]);

  // QB Customer Center: the list on the left, the chosen customer's (or job's) transactions on the right.
  const [layout, setLayout] = useCenterLayout();
  const wide = layout === 'list';
  const center = useCenterSelection(allCenterIds, !wide && !loading);
  const selectedJob: CenterJob | null = center.selectedId?.startsWith('job:')
    ? (custJobs.find((j) => j.id === center.selectedId!.slice(4)) ?? null)
    : null;
  const selected = selectedJob
    ? (visibleCustomers.find((c) => c.id === selectedJob.customerId) ??
      customers.find((c) => c.id === selectedJob.customerId) ??
      null)
    : (visibleCustomers.find((c) => c.id === center.selectedId) ?? null);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Customer Center"
        icon={Users}
        action={
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-navy/60 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeInactive}
                onChange={(e) => setIncludeInactive(e.target.checked)}
                className="rounded border-slate-300 text-electric focus:ring-electric/40"
              />
              Show inactive
            </label>
            <Button
              variant="secondary"
              onClick={() => setLayout(wide ? 'center' : 'list')}
              title={wide ? 'Show the list beside the chosen customer and its transactions' : 'Show the full customer list with every column'}
            >
              {wide ? 'Center View' : 'Full List'}
            </Button>
            {wide && customFieldNames.length > 0 && (
              <label className="flex items-center gap-2 text-sm text-navy/60 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={showCustomCols}
                  onChange={(e) => setShowCustomCols(e.target.checked)}
                  className="rounded border-slate-300 text-electric focus:ring-electric/40"
                />
                Show custom fields
              </label>
            )}
            <Button
              variant="secondary"
              onClick={() => setDefineOpen(true)}
              title="Define up to 7 custom fields for customers"
            >
              <ListPlus className="h-4 w-4" />
              Custom Fields
            </Button>
            <Button
              variant="secondary"
              onClick={() => window.open('/api/export/customers.csv', '_blank')}
              title="Export the customer list to CSV"
            >
              <Download className="h-4 w-4" />
              Export CSV
            </Button>
            <Link href="/lists/multiple?list=customers">
              <Button variant="secondary" title="Add or edit many customers at once (paste from Excel)">
                <ListPlus className="h-4 w-4" />
                Add/Edit Multiple
              </Button>
            </Link>
            <Button onClick={openAddModal}>
              <Plus className="h-4 w-4" />
              Add Customer
            </Button>
          </div>
        }
      />

      {!loading && customers.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3" data-filter-form="">
          <SearchInput
            id="customers-search"
            aria-label="Search customers"
            placeholder="Search customers by name, company, email, phone…"
            value={search}
            onChange={setSearch}
          />
          <Select
            aria-label="Customer view filter"
            value={balanceView}
            onChange={(e) => setBalanceView(e.target.value as 'all' | 'open')}
            className="w-52 bg-white"
          >
            <option value="all">All customers ({customers.length})</option>
            <option value="open">Customers with open balance</option>
          </Select>
          {(search || balanceView !== 'all') && (
            <span className="text-xs text-navy/50">
              Showing {visibleCustomers.length} of {customers.length}
            </span>
          )}
        </div>
      )}

      <div ref={center.ref} className={wide ? undefined : 'grid items-start gap-4 lg:grid-cols-[minmax(18rem,26rem)_1fr]'}>
      <Card className={wide ? undefined : 'max-h-[80vh] overflow-auto'}>
        {loading ? (
          <div className="flex items-center justify-center py-20 text-navy/40">
            <Spinner className="h-6 w-6" />
          </div>
        ) : loadError && customers.length === 0 ? (
          <LoadFailed message={loadError} onRetry={() => void fetchCustomers()} retrying={loading} />
        ) : customers.length === 0 ? (
          <EmptyState
            icon={Users}
            title={includeInactive ? 'No customers found' : 'No customers yet'}
            message={
              includeInactive
                ? 'There are no customers, active or inactive.'
                : 'Add your first customer to get started.'
            }
            action={
              <Button onClick={openAddModal}>
                <Plus className="h-4 w-4" /> Add Customer
              </Button>
            }
          />
        ) : visibleCustomers.length === 0 ? (
          <div className="py-12 text-center text-sm text-navy/50">
            No customers match your filter.{' '}
            <button
              type="button"
              className="font-semibold text-electric hover:underline"
              onClick={() => {
                setSearch('');
                setBalanceView('all');
              }}
            >
              Reset
            </button>
          </div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Name</Th>
                {wide && (
                  <>
                    <Th>Company</Th>
                    <Th>Email</Th>
                    <Th>Phone</Th>
                    <Th>Terms</Th>
                    {showCustomCols &&
                      customFieldNames.map((name) => <Th key={name}>{name}</Th>)}
                  </>
                )}
                <Th numeric>Balance Total</Th>
                {wide && <Th>Status</Th>}
                <Th className="text-right">{wide ? 'Actions' : <span className="sr-only">Actions</span>}</Th>
              </tr>
            </thead>
            <tbody>
              {visibleCustomers.map((c) => (
                <Fragment key={c.id}>
                <Tr
                  key={c.id}
                  {...{ [CENTER_ROW_ATTR]: c.id }}
                  data-list-label={c.displayName}
                  data-quick-report={quickReportHref('customer', c.id)}
                  data-use-prefill={listItemPrefill({ customerId: c.id })}
                  onDoubleClick={() => openEditModal(c)}
                  title="Double-click to edit customer"
                >
                  <Td className="font-semibold text-navy">
                    {c.displayName}
                    {!wide && !c.isActive && <span className="ml-2 text-xs font-normal text-navy/40">(inactive)</span>}
                  </Td>
                  {wide && (
                  <>
                  <Td className="text-navy/70">{c.companyName ?? '-'}</Td>
                  <Td className="text-navy/70">
                    {c.email ? (
                      <a
                        href={`mailto:${c.email}`}
                        {...MAIL_LINK_PROPS}
                        className="text-electric hover:underline"
                      >
                        {c.email}
                      </a>
                    ) : (
                      '-'
                    )}
                  </Td>
                  <Td className="text-navy/70">{c.phone ?? '-'}</Td>
                  <Td className="text-navy/70">{termsLabel(c)}</Td>
                  {showCustomCols &&
                    customFieldNames.map((name) => (
                      <Td key={name} className="text-navy/70">
                        {c.customFields?.[name] || '-'}
                      </Td>
                    ))}
                  </>
                  )}
                  <Td numeric className="font-semibold text-navy">
                    {/* QB View Balance: the server blanks balances the role may not see. */}
                    {(c as { balanceHidden?: boolean }).balanceHidden ? (
                      <span className="font-normal text-navy/40" title={HIDDEN_BALANCE_TITLE}>Hidden</span>
                    ) : (
                      formatCurrency(c.balanceTotal ?? c.balance)
                    )}
                  </Td>
                  {wide && (
                  <Td>
                    {c.isActive ? (
                      <Badge tone="success">Active</Badge>
                    ) : (
                      <Badge tone="neutral">Inactive</Badge>
                    )}
                  </Td>
                  )}
                  <Td className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openEditModal(c)}
                        title="Edit customer"
                        aria-label={wide ? undefined : 'Edit customer'}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        {wide && 'Edit'}
                      </Button>
                      {c.isActive && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setJobFor(c);
                            setJobName('');
                          }}
                          title="Add Job (a job for this customer, QuickBooks Customer:Job)"
                          aria-label={wide ? undefined : 'Add Job'}
                        >
                          <Briefcase className="h-3.5 w-3.5" />
                          {wide && 'Add Job'}
                        </Button>
                      )}
                      {c.isActive && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setDeactivateTarget(c)}
                          title="Deactivate customer"
                          aria-label={wide ? undefined : 'Deactivate customer'}
                          className="text-red-500 hover:bg-red-50"
                        >
                          <UserX className="h-3.5 w-3.5" />
                          {wide && 'Deactivate'}
                        </Button>
                      )}
                      {!c.isActive && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleMakeActive(c)}
                          title="Make this customer active again"
                          aria-label={wide ? undefined : 'Make Active'}
                        >
                          <UserCheck className="h-3.5 w-3.5" />
                          {wide && 'Make Active'}
                        </Button>
                      )}
                    </div>
                  </Td>
                </Tr>
                {(visibleJobsByCustomer.get(c.id) ?? []).map((j) => (
                    <Tr
                      key={j.id}
                      {...{ [CENTER_ROW_ATTR]: `job:${j.id}` }}
                      data-list-label={`${c.displayName}:${j.name}`}
                      className="cursor-pointer"
                    >
                      <Td className="pl-8 text-navy/80">
                        <span className="mr-1.5 text-navy/40" aria-hidden="true">
                          {'◆'}
                        </span>
                        {j.name}
                        <span className="sr-only"> (job of {c.displayName})</span>
                      </Td>
                      {wide && <Td colSpan={4 + (showCustomCols ? customFieldNames.length : 0)} />}
                      <Td />
                      {wide && <Td>{j.isActive === false ? <Badge tone="neutral">Inactive</Badge> : <Badge tone="info">Job</Badge>}</Td>}
                      <Td className="text-right">
                        <Link
                          href={`/invoices?new=1&job=${j.id}`}
                          onClick={(e) => e.stopPropagation()}
                          className="text-xs font-semibold text-electric hover:underline"
                        >
                          Invoice
                        </Link>
                      </Td>
                    </Tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {!wide && !loading && customers.length > 0 && (
        <CenterDetail
          kind="customer"
          record={selected ? { ...selected, termsLabel: termsLabel(selected) } : null}
          job={selectedJob}
          onEdit={(id) => {
            const c = customers.find((x) => x.id === id);
            if (c) openEditModal(c);
          }}
        />
      )}
      </div>

      {/* ---- Add Job (QuickBooks Customer:Job) ---- */}
      <Modal
        open={jobFor !== null}
        onClose={() => setJobFor(null)}
        title={jobFor ? `Add Job for ${jobFor.displayName}` : 'Add Job'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setJobFor(null)} disabled={jobSaving}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="add-job-form"
              loading={jobSaving}
              disabled={!jobName.trim()}
            >
              OK
            </Button>
          </>
        }
      >
        <form
          id="add-job-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!jobFor || !jobName.trim()) return;
            setJobSaving(true);
            try {
              await api.post('/api/jobs', { name: jobName.trim(), customerId: jobFor.id });
              toast(`Job "${jobFor.displayName}:${jobName.trim()}" added.`, 'success');
              setJobFor(null);
              setCustJobs(await api.get<typeof custJobs>('/api/jobs'));
            } catch (err) {
              toast(err instanceof ApiError ? err.message : 'Could not add the job.', 'danger');
            } finally {
              setJobSaving(false);
            }
          }}
        >
          <Label htmlFor="job-name" required>Job name</Label>
          <Input id="job-name" autoFocus value={jobName} onChange={(e) => setJobName(e.target.value)} placeholder="e.g. Kitchen Remodel" />
          <p className="mt-2 text-xs text-navy/50">
            Pick it on invoices as {jobFor ? `${jobFor.displayName}:` : 'Customer:'}
            {jobName.trim() || 'Job'}. Budgets, dates and job types are on the Jobs list.
          </p>
        </form>
      </Modal>

      {/* ---- Add customer modal ---- */}
      <Modal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add Customer"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAddOpen(false)} disabled={addSaving}>
              Cancel
            </Button>
            <Button onClick={handleAdd} loading={addSaving}>
              Create Customer
            </Button>
          </>
        }
      >
        <CustomerForm
          form={addForm}
          onChange={updateAddForm}
          termsList={termsList}
          taxCodes={taxCodes}
          taxRates={taxRates}
          priceLevels={priceLevels}
          shipTos={addShipTos}
          onShipTosChange={setAddShipTos}
          customerTypes={customerTypes}
          isNew
          customFieldNames={customFieldNames}
          customValues={addCustom}
          onCustomChange={(name, value) => setAddCustom((prev) => ({ ...prev, [name]: value }))}
        />
      </Modal>

      {/* ---- Edit customer modal ---- */}
      <Modal
        open={editOpen}
        onClose={() => { setEditOpen(false); setEditTarget(null); }}
        title={`Edit: ${editTarget?.displayName ?? ''}`}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => { setEditOpen(false); setEditTarget(null); }}
              disabled={editSaving}
            >
              Cancel
            </Button>
            <Button onClick={handleEdit} loading={editSaving}>
              Save Changes
            </Button>
          </>
        }
      >
        <CustomerForm
          form={editForm}
          onChange={updateEditForm}
          termsList={termsList}
          taxCodes={taxCodes}
          taxRates={taxRates}
          priceLevels={priceLevels}
          shipTos={editShipTos}
          onShipTosChange={setEditShipTos}
          customerTypes={customerTypes}
          customFieldNames={customFieldNames}
          customValues={editCustom}
          onCustomChange={(name, value) => setEditCustom((prev) => ({ ...prev, [name]: value }))}
        />
        {editTarget && <EntityNotes entityType="customer" entityId={editTarget.id} />}
        <AttachmentPanel className="mt-4" entityType="customer" entityId={editTarget?.id} />
      </Modal>

      {/* ---- Define custom fields modal ---- */}
      <DefineFieldsModal
        open={defineOpen}
        onClose={() => setDefineOpen(false)}
        initialNames={customFieldNames}
        onSaved={(names) => {
          setCustomFieldNames(names);
          fetchCustomers();
        }}
      />

      {/* ---- Deactivate confirm modal ---- */}
      <ConfirmDialog
        open={!!deactivateTarget}
        title="Deactivate Customer"
        message={
          <>
            Are you sure you want to deactivate{' '}
            <strong className="text-navy">{deactivateTarget?.displayName}</strong>? They will no
            longer appear in active customer lists, but all historical invoices and payments will
            be preserved.
          </>
        }
        confirmLabel="Yes, Deactivate"
        tone="danger"
        loading={deactivating}
        onConfirm={handleDeactivate}
        onClose={() => setDeactivateTarget(null)}
      />
    </main>
  );
}

export default function CustomersPage() {
  return (
    <Suspense fallback={null}>
      <CustomersPageContent />
    </Suspense>
  );
}
