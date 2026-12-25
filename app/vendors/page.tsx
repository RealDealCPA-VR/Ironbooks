'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { MAIL_LINK_PROPS } from '@/lib/mailLink';
import { CustomFieldInputs, saveCustomFieldValues, useCustomFieldNames } from '@/components/CustomFieldInputs';
import {
  Truck,
  Pencil,
  Trash2,
  Plus,
  Phone,
  Mail,
  Download,
  UserCheck,
} from 'lucide-react';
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
  Spinner,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  PageHeader,
  toast,
} from '@/components/ui';
import { quickReportHref } from '@/lib/shortcuts';
import { listItemPrefill } from '@/lib/keyboardTargets';
import { api } from '@/lib/client';
// wave2 prefs: default terms from Preferences + attachments on the record
import { usePreferences } from '@/lib/usePreferences';
import AttachmentPanel from '@/components/AttachmentPanel';
import { formatCurrency } from '@/lib/money';
import { HIDDEN_BALANCE_TITLE } from '@/lib/permissions/balances';
import { useFocusParam } from '@/lib/useFocusParam';
import { EntityNotes } from '@/components/lists/EntityNotes';
import Link from 'next/link';
import CenterDetail, { CENTER_ROW_ATTR, useCenterLayout, useCenterSelection } from '@/components/lists/CenterDetail';
import LoadFailed from '@/components/LoadFailed';
import { todayISO } from '@/lib/dates';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Vendor {
  id: string;
  displayName: string;
  companyName: string | null;
  email: string | null;
  phone: string | null;
  terms: string | null;
  is1099: boolean;
  taxId?: string | null;
  address?: Record<string, string> | null;
  balance: string;
  isActive: boolean;
  notes: string | null;
  termsId?: string | null;
  /** wave2 purchases: check / pre-fill / currency fields. */
  printOnCheckAs?: string | null;
  accountNumber?: string | null;
  currency?: string | null;
  prefillAccountIds?: string[] | null;
  /** B4: Vendor Type list entry. */
  vendorTypeId?: string | null;
  /** Values of the company's custom fields for vendors (Preferences > Custom Fields). */
  customFields?: Record<string, string> | null;
}

/** B4: Vendor Type list entry (GET /api/type-lists/vendor). */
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

interface TermsOption {
  id: string;
  name: string;
  isActive: boolean;
}

interface AccountOption {
  id: string;
  code: string;
  name: string;
  isActive?: boolean;
}

interface CurrencyOption {
  code: string;
  name: string;
  isBase: boolean;
}

interface VendorFormState {
  displayName: string;
  companyName: string;
  email: string;
  phone: string;
  terms: string;
  termsId: string;
  is1099: boolean;
  taxId: string;
  addrLine1: string;
  addrLine2: string;
  addrCity: string;
  addrState: string;
  addrZip: string;
  addrCountry: string;
  notes: string;
  printOnCheckAs: string;
  accountNumber: string;
  currency: string;
  /** Always three slots; '' = unused. */
  prefillAccountIds: [string, string, string];
  vendorTypeId: string;
  /** New vendor only (QB "Opening Balance ... as of"). */
  openingBalance: string;
  openingBalanceDate: string;
}

const EMPTY_FORM: VendorFormState = {
  displayName: '',
  companyName: '',
  email: '',
  phone: '',
  terms: 'net_30',
  termsId: '',
  is1099: false,
  taxId: '',
  addrLine1: '',
  addrLine2: '',
  addrCity: '',
  addrState: '',
  addrZip: '',
  addrCountry: '',
  notes: '',
  printOnCheckAs: '',
  accountNumber: '',
  currency: '',
  prefillAccountIds: ['', '', ''],
  vendorTypeId: '',
  openingBalance: '',
  openingBalanceDate: '',
};

const TERMS_OPTIONS = [
  { value: 'due_on_receipt', label: 'Due on Receipt' },
  { value: 'net_15', label: 'Net 15' },
  { value: 'net_30', label: 'Net 30' },
  { value: 'net_45', label: 'Net 45' },
  { value: 'net_60', label: 'Net 60' },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function termsLabel(terms: string | null): string {
  if (!terms) return '';
  const found = TERMS_OPTIONS.find((o) => o.value === terms);
  return found ? found.label : terms;
}

function balanceTone(balance: string): 'danger' | 'neutral' {
  return Number(balance) > 0 ? 'danger' : 'neutral';
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

function VendorsPageContent() {
  const prefs = usePreferences();
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // "Show inactive": lists vendors made inactive too, each with Make Active.
  const [includeInactive, setIncludeInactive] = useState(false);
  const [accountOptions, setAccountOptions] = useState<AccountOption[]>([]);
  const [currencyOptions, setCurrencyOptions] = useState<CurrencyOption[]>([]);

  // Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingVendor, setEditingVendor] = useState<Vendor | null>(null);
  const [form, setForm] = useState<VendorFormState>(EMPTY_FORM);
  // Custom fields defined for vendors, and this vendor's values.
  const customFieldNames = useCustomFieldNames('vendor');
  const [customValues, setCustomValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // Terms list (wave-2 lists)
  const [termsList, setTermsList] = useState<TermsOption[]>([]);
  // B4: Vendor Type list; an edit sends the type only when the list loaded (never clears it unseen).
  const [vendorTypes, setVendorTypes] = useState<TypeOption[]>([]);
  const [vendorTypesLoaded, setVendorTypesLoaded] = useState(false);
  useEffect(() => {
    api
      .get<{ entries: TermsOption[] }>('/api/lists/terms?includeInactive=true')
      .then((d) => setTermsList(d.entries))
      .catch(() => {});
    api
      .get<{ types: TypeOption[] }>('/api/type-lists/vendor')
      .then((d) => {
        setVendorTypes(Array.isArray(d.types) ? d.types : []);
        setVendorTypesLoaded(true);
      })
      .catch(() => {});
  }, []);

  // Deactivate confirm
  const [deactivateTarget, setDeactivateTarget] = useState<Vendor | null>(null);
  const [deactivating, setDeactivating] = useState(false);

  // ---- Fetch ----
  async function fetchVendors() {
    setLoading(true);
    setLoadError(null);
    try {
      // Balances come from the A/P ledger (the stored vendors.balance column is not kept up to date).
      const data = await api.get<Vendor[]>(
        includeInactive ? '/api/vendors?includeInactive=true&withBalances=true' : '/api/vendors?withBalances=true',
      );
      setVendors(data);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to load vendors';
      setLoadError(message);
      toast(message, 'danger');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchVendors();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [includeInactive]);

  useEffect(() => {
    // Lists for the pre-fill account and currency pickers (non-fatal if unavailable).
    api
      .get<AccountOption[]>('/api/accounts')
      .then((rows) => setAccountOptions(rows.filter((a) => a.isActive !== false)))
      .catch(() => setAccountOptions([]));
    api
      .get<CurrencyOption[]>('/api/currencies')
      .then(setCurrencyOptions)
      .catch(() => setCurrencyOptions([]));
  }, []);

  // ---- Open Add modal ----
  function openAdd() {
    setEditingVendor(null);
    // Preferences > Bills: default terms for new vendors.
    setForm({ ...EMPTY_FORM, terms: prefs.company.defaultVendorTerms, openingBalanceDate: todayISO() });
    setCustomValues({});
    setModalOpen(true);
  }

  // ---- Open Edit modal ----
  function openEdit(vendor: Vendor) {
    setEditingVendor(vendor);
    setForm({
      displayName: vendor.displayName,
      companyName: vendor.companyName ?? '',
      email: vendor.email ?? '',
      phone: vendor.phone ?? '',
      terms: vendor.terms ?? '',
      termsId: vendor.termsId ?? '',
      is1099: vendor.is1099,
      taxId: vendor.taxId ?? '',
      addrLine1: vendor.address?.line1 ?? vendor.address?.street ?? '',
      addrLine2: vendor.address?.line2 ?? '',
      addrCity: vendor.address?.city ?? '',
      addrState: vendor.address?.state ?? '',
      addrZip: vendor.address?.zip ?? vendor.address?.postalCode ?? '',
      addrCountry: vendor.address?.country ?? '',
      notes: vendor.notes ?? '',
      printOnCheckAs: vendor.printOnCheckAs ?? '',
      accountNumber: vendor.accountNumber ?? '',
      currency: vendor.currency ?? '',
      prefillAccountIds: [0, 1, 2].map((i) => vendor.prefillAccountIds?.[i] ?? '') as [string, string, string],
      vendorTypeId: vendor.vendorTypeId ?? '',
      openingBalance: '',
      openingBalanceDate: '',
    });
    setCustomValues({ ...(vendor.customFields ?? {}) });
    setModalOpen(true);
  }

  // Auto-open the edit modal when arriving via global search (?focus=<id>)
  useFocusParam(vendors, loading, openEdit);

  function closeModal() {
    setModalOpen(false);
    setEditingVendor(null);
    setForm(EMPTY_FORM);
  }

  // ---- Field change handler ----
  function setField<K extends keyof VendorFormState>(key: K, value: VendorFormState[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function setPrefill(index: number, accountId: string) {
    setForm((prev) => {
      const next = [...prev.prefillAccountIds] as [string, string, string];
      next[index] = accountId;
      return { ...prev, prefillAccountIds: next };
    });
  }

  const foreignCurrencies = currencyOptions.filter((c) => !c.isBase);

  // ---- Save (create or update) ----
  async function handleSave() {
    if (!form.displayName.trim()) {
      toast('Display name is required.', 'danger');
      return;
    }
    setSaving(true);
    try {
      const addrObj: Record<string, string> = {};
      if (form.addrLine1.trim()) addrObj.line1 = form.addrLine1.trim();
      if (form.addrLine2.trim()) addrObj.line2 = form.addrLine2.trim();
      if (form.addrCity.trim()) addrObj.city = form.addrCity.trim();
      if (form.addrState.trim()) addrObj.state = form.addrState.trim();
      if (form.addrZip.trim()) addrObj.zip = form.addrZip.trim();
      if (form.addrCountry.trim()) addrObj.country = form.addrCountry.trim();
      const payload = {
        displayName: form.displayName.trim(),
        companyName: form.companyName.trim() || null,
        email: form.email.trim() || null,
        phone: form.phone.trim() || null,
        address: Object.keys(addrObj).length > 0 ? addrObj : null,
        // Terms change only when a Terms list entry is picked (an older setting is kept otherwise).
        ...(form.termsId ? { termsId: form.termsId } : {}),
        is1099: form.is1099,
        taxId: form.taxId.trim() || null,
        notes: form.notes.trim() || null,
        printOnCheckAs: form.printOnCheckAs.trim() || null,
        accountNumber: form.accountNumber.trim() || null,
        currency: form.currency || null,
        prefillAccountIds: [...new Set(form.prefillAccountIds.filter(Boolean))],
        ...(vendorTypesLoaded || !editingVendor ? { vendorTypeId: form.vendorTypeId || null } : {}),
      };

      // The vendor is saved first; its custom-field values go with it (a failure there is said,
      // and the vendor stays saved).
      const saveCustom = async (id: string | undefined, original?: Record<string, string> | null) => {
        if (!id) return;
        try {
          await saveCustomFieldValues('vendor', id, customFieldNames, customValues, original !== undefined ? { original } : undefined);
        } catch (cfErr) {
          toast(`The vendor was saved, but its custom fields were not: ${cfErr instanceof Error ? cfErr.message : 'the save failed'}`, 'danger');
        }
      };

      if (editingVendor) {
        await api.patch(`/api/vendors/${editingVendor.id}`, payload);
        // Only what changed; a field cleared on the form is cleared on the vendor.
        await saveCustom(editingVendor.id, editingVendor.customFields ?? null);
        toast('Vendor updated.', 'success');
      } else {
        // QB "Opening Balance ... as of": recorded as a bill in the same save.
        const created = await api.post<{ id?: string; openingBalanceDoc?: { kind: string } }>('/api/vendors', {
          ...payload,
          openingBalance: form.openingBalance.trim() || undefined,
          openingBalanceDate: form.openingBalance.trim() ? form.openingBalanceDate || undefined : undefined,
        });
        await saveCustom(created.id);
        const ob = created.openingBalanceDoc;
        toast(
          ob
            ? `Vendor created. The opening balance is recorded as ${ob.kind === 'bill' ? 'a bill' : 'a vendor credit'}.`
            : 'Vendor created.',
          'success',
        );
      }

      closeModal();
      await fetchVendors();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to save vendor';
      toast(message, 'danger');
    } finally {
      setSaving(false);
    }
  }

  // ---- Deactivate ----
  async function handleDeactivate() {
    if (!deactivateTarget) return;
    setDeactivating(true);
    try {
      await api.del(`/api/vendors/${deactivateTarget.id}`);
      toast(`"${deactivateTarget.displayName}" deactivated.`, 'success');
      setDeactivateTarget(null);
      await fetchVendors();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to deactivate vendor';
      toast(message, 'danger');
    } finally {
      setDeactivating(false);
    }
  }

  /** Make an inactive vendor active again (shown on the rows of "Show inactive"). */
  async function handleMakeActive(v: Vendor) {
    try {
      await api.patch(`/api/vendors/${v.id}`, { isActive: true });
      toast(`${v.displayName} is active again`, 'success');
      await fetchVendors();
    } catch (err: unknown) {
      toast(err instanceof Error ? err.message : 'Could not make the vendor active', 'danger');
    }
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const vendorTerms = (v: (typeof vendors)[number]) =>
    (v.termsId ? termsList.find((t) => t.id === v.termsId)?.name : undefined) ?? termsLabel(v.terms);

  const [search, setSearch] = useState('');
  const [vendorView, setVendorView] = useState<'all' | 'open' | '1099'>('all');
  const visibleVendors = useMemo(() => {
    const q = search.trim().toLowerCase();
    return vendors.filter((v) => {
      if (vendorView === 'open' && Number(v.balance ?? 0) === 0) return false;
      if (vendorView === '1099' && !v.is1099) return false;
      if (!q) return true;
      return (
        v.displayName.toLowerCase().includes(q) ||
        (v.companyName ?? '').toLowerCase().includes(q) ||
        (v.email ?? '').toLowerCase().includes(q) ||
        (v.phone ?? '').toLowerCase().includes(q)
      );
    });
  }, [vendors, search, vendorView]);

  // QB Vendor Center: the list on the left, the chosen vendor's transactions on the right.
  const [layout, setLayout] = useCenterLayout();
  const wide = layout === 'list';
  const center = useCenterSelection(
    visibleVendors.map((v) => v.id),
    !wide && !loading,
  );
  const selected = visibleVendors.find((v) => v.id === center.selectedId) ?? null;

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Vendor Center"
        icon={Truck}
        action={
          <div className="flex items-center gap-2">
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
              title={wide ? 'Show the list beside the chosen vendor and its transactions' : 'Show the full vendor list with every column'}
            >
              {wide ? 'Center View' : 'Full List'}
            </Button>
            <Button
              variant="secondary"
              onClick={() => window.open('/api/export/vendors.csv', '_blank')}
              title="Export the vendor list to CSV"
            >
              <Download className="h-4 w-4" />
              Export CSV
            </Button>
            <Link href="/lists/multiple?list=vendors">
              <Button variant="secondary" title="Add or edit many vendors at once (paste from Excel)">
                Add/Edit Multiple
              </Button>
            </Link>
            <Button onClick={openAdd}>
              <Plus className="h-4 w-4" />
              Add Vendor
            </Button>
          </div>
        }
      />

      {!loading && vendors.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3" data-filter-form="">
          <SearchInput
            id="vendors-search"
            aria-label="Search vendors"
            placeholder="Search vendors by name, company, email, phone…"
            value={search}
            onChange={setSearch}
          />
          <Select
            aria-label="Vendor view filter"
            value={vendorView}
            onChange={(e) => setVendorView(e.target.value as 'all' | 'open' | '1099')}
            className="w-52 bg-white"
          >
            <option value="all">All vendors ({vendors.length})</option>
            <option value="open">Vendors with open balance</option>
            <option value="1099">1099 vendors only</option>
          </Select>
          {(search || vendorView !== 'all') && (
            <span className="text-xs text-navy/50">
              Showing {visibleVendors.length} of {vendors.length}
            </span>
          )}
        </div>
      )}

      <div ref={center.ref} className={wide ? undefined : 'grid items-start gap-4 lg:grid-cols-[minmax(18rem,26rem)_1fr]'}>
      <Card className={wide ? 'p-0 overflow-hidden' : 'p-0 max-h-[80vh] overflow-auto'}>
        {loading ? (
          <div className="flex items-center justify-center py-20 text-navy/40 text-sm gap-2">
            <Spinner className="h-5 w-5 text-electric" />
            Loading vendors...
          </div>
        ) : loadError && vendors.length === 0 ? (
          <LoadFailed message={loadError} onRetry={() => void fetchVendors()} retrying={loading} />
        ) : vendors.length === 0 ? (
          <EmptyState
            icon={Truck}
            title={includeInactive ? 'No vendors found' : 'No vendors yet'}
            message={
              includeInactive
                ? 'There are no vendors, active or inactive.'
                : 'Add the businesses you buy from to start entering bills and expenses.'
            }
            action={
              <Button variant="secondary" size="sm" onClick={openAdd}>
                <Plus className="h-4 w-4" />
                Add your first vendor
              </Button>
            }
          />
        ) : visibleVendors.length === 0 ? (
          <div className="py-12 text-center text-sm text-navy/50">
            No vendors match your filter.{' '}
            <button
              type="button"
              className="font-semibold text-electric hover:underline"
              onClick={() => {
                setSearch('');
                setVendorView('all');
              }}
            >
              Reset
            </button>
          </div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Vendor</Th>
                {wide && (
                  <>
                    <Th>Email</Th>
                    <Th>Phone</Th>
                    <Th>Terms</Th>
                    <Th>1099</Th>
                  </>
                )}
                <Th numeric>Balance</Th>
                <Th className="text-right">{wide ? 'Actions' : <span className="sr-only">Actions</span>}</Th>
              </tr>
            </thead>
            <tbody>
              {visibleVendors.map((v) => (
                <Tr
                  key={v.id}
                  {...{ [CENTER_ROW_ATTR]: v.id }}
                  data-list-label={v.displayName}
                  data-quick-report={quickReportHref('vendor', v.id)}
                  data-use-prefill={listItemPrefill({ vendorId: v.id })}
                  onDoubleClick={() => openEdit(v)}
                  title="Double-click to edit vendor"
                >
                  <Td>
                    <div className="font-semibold text-navy">
                      {v.displayName}
                      {!v.isActive && <span className="ml-2 text-xs font-normal text-navy/40">(inactive)</span>}
                    </div>
                    {wide && v.companyName && (
                      <div className="text-xs text-navy/50 mt-0.5">{v.companyName}</div>
                    )}
                  </Td>
                  {wide && (
                  <>
                  <Td>
                    {v.email ? (
                      <a
                        href={`mailto:${v.email}`}
                        {...MAIL_LINK_PROPS}
                        className="inline-flex items-center gap-1 text-electric hover:underline text-sm"
                      >
                        <Mail className="h-3.5 w-3.5" />
                        {v.email}
                      </a>
                    ) : (
                      <span className="text-navy/30 text-sm">—</span>
                    )}
                  </Td>
                  <Td>
                    {v.phone ? (
                      <span className="inline-flex items-center gap-1 text-sm text-navy/70">
                        <Phone className="h-3.5 w-3.5 text-navy/40" />
                        {v.phone}
                      </span>
                    ) : (
                      <span className="text-navy/30 text-sm">—</span>
                    )}
                  </Td>
                  <Td>
                    <span className="text-sm text-navy/70">{vendorTerms(v)}</span>
                  </Td>
                  <Td>
                    {v.is1099 ? (
                      <Badge tone="warning">1099</Badge>
                    ) : (
                      <span className="text-navy/30 text-sm">—</span>
                    )}
                  </Td>
                  </>
                  )}
                  <Td numeric>
                    <span
                      className={
                        Number(v.balance) > 0
                          ? 'font-semibold text-red-500'
                          : 'text-navy/60'
                      }
                    >
                      {/* QB View Balance: the server blanks balances the role may not see. */}
                      {(v as { balanceHidden?: boolean }).balanceHidden ? (
                        <span title={HIDDEN_BALANCE_TITLE}>Hidden</span>
                      ) : (
                        formatCurrency(v.balance)
                      )}
                    </span>
                  </Td>
                  <Td className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openEdit(v)}
                        title="Edit vendor"
                      >
                        <Pencil className="h-4 w-4" />
                      </Button>
                      {v.isActive ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-red-400 hover:text-red-600 hover:bg-red-50"
                          onClick={() => setDeactivateTarget(v)}
                          title="Deactivate vendor"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleMakeActive(v)}
                          title="Make this vendor active again"
                          aria-label={wide ? undefined : 'Make Active'}
                        >
                          <UserCheck className="h-4 w-4" />
                          {wide && 'Make Active'}
                        </Button>
                      )}
                    </div>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {!wide && !loading && vendors.length > 0 && (
        <CenterDetail
          kind="vendor"
          record={selected ? { ...selected, termsLabel: vendorTerms(selected) } : null}
          onEdit={(id) => {
            const v = vendors.find((x) => x.id === id);
            if (v) openEdit(v);
          }}
        />
      )}
      </div>

      {/* ---- Add / Edit Modal ---- */}
      <Modal
        open={modalOpen}
        onClose={closeModal}
        title={editingVendor ? 'Edit Vendor' : 'Add Vendor'}
        footer={
          <>
            <Button variant="secondary" onClick={closeModal} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={handleSave} loading={saving}>
              {editingVendor ? 'Save Changes' : 'Create Vendor'}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {/* Display Name */}
          <div>
            <Label htmlFor="displayName">
              Display Name <span className="text-red-400">*</span>
            </Label>
            <Input
              id="displayName"
              autoFocus
              placeholder="e.g. Acme Supplies"
              value={form.displayName}
              onChange={(e) => setField('displayName', e.target.value)}
            />
          </div>

          {/* Company Name */}
          <div>
            <Label htmlFor="companyName">Company Name</Label>
            <Input
              id="companyName"
              placeholder="e.g. Acme Corp LLC"
              value={form.companyName}
              onChange={(e) => setField('companyName', e.target.value)}
            />
          </div>

          {/* Email & Phone side-by-side */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                placeholder="vendor@example.com"
                value={form.email}
                onChange={(e) => setField('email', e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="phone">Phone</Label>
              <Input
                id="phone"
                type="tel"
                placeholder="(555) 000-0000"
                value={form.phone}
                onChange={(e) => setField('phone', e.target.value)}
              />
            </div>
          </div>

          {/* Payment Terms */}
          <div>
            <Label htmlFor="terms">Payment Terms</Label>
            <Select id="terms" value={form.termsId} onChange={(e) => setField('termsId', e.target.value)}>
              <option value="">{form.terms && !form.termsId ? `${termsLabel(form.terms)} (old setting)` : '—'}</option>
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

          {/* Opening balance (QB New Vendor "Opening Balance ... as of") — new vendors only */}
          {!editingVendor && (
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label htmlFor="openingBalance">Opening balance</Label>
                <AmountInput
                  id="openingBalance"
                  placeholder="0.00"
                  value={form.openingBalance}
                  onChange={(e) => setField('openingBalance', e.target.value)}
                  onValueCommit={(v) => setField('openingBalance', v)}
                />
              </div>
              <div>
                <Label htmlFor="openingBalanceDate">as of</Label>
                <DateInput
                  id="openingBalanceDate"
                  value={form.openingBalanceDate}
                  onChange={(e) => setField('openingBalanceDate', e.target.value)}
                />
              </div>
              <p className="col-span-2 -mt-2 text-xs text-navy/50">
                What you owe this vendor on that date. It is recorded as a bill from the vendor (on
                Uncategorized Expenses), so it shows in Pay Bills and on A/P aging. Leave blank for none.
              </p>
            </div>
          )}

          {/* Vendor Type (B4) */}
          <div>
            <Label htmlFor="vendorType">Vendor type</Label>
            <Select id="vendorType" value={form.vendorTypeId} onChange={(e) => setField('vendorTypeId', e.target.value)}>
              <option value="">—</option>
              {vendorTypes
                .filter((t) => t.isActive || t.id === form.vendorTypeId)
                .map((t) => ({ t, name: typeFullName(t, vendorTypes) }))
                .sort((a, b) => a.name.localeCompare(b.name))
                .map(({ t, name }) => (
                  <option key={t.id} value={t.id}>
                    {name}
                    {t.isActive ? '' : ' — inactive'}
                  </option>
                ))}
            </Select>
            <p className="mt-1 text-xs text-navy/50">
              Groups vendors (Suppliers, Contractors…) for report filters. Edit the choices on the{' '}
              <Link href="/lists?list=vendor-types" className="text-electric hover:underline">Vendor Types list</Link>.
            </p>
          </div>

          {/* Check printing (QB "Print on check as" + account number on the memo line) */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label htmlFor="printOnCheckAs">Print on check as</Label>
              <Input
                id="printOnCheckAs"
                placeholder={form.displayName.trim() || 'Same as display name'}
                value={form.printOnCheckAs}
                onChange={(e) => setField('printOnCheckAs', e.target.value)}
              />
              <p className="text-xs text-navy/50 mt-1">The name printed on the &quot;Pay to the order of&quot; line.</p>
            </div>
            <div>
              <Label htmlFor="accountNumber">Account no. (printed on check memo)</Label>
              <Input
                id="accountNumber"
                placeholder="Your account number with this vendor"
                value={form.accountNumber}
                onChange={(e) => setField('accountNumber', e.target.value)}
              />
              <p className="text-xs text-navy/50 mt-1">Shown on the memo line when a check has no memo.</p>
            </div>
          </div>

          {/* Pre-fill accounts */}
          <div>
            <Label>Pre-fill accounts</Label>
            <p className="text-xs text-navy/50 mb-2">
              Up to three accounts filled in automatically when you enter a bill, check or card charge for
              this vendor.
            </p>
            <div className="grid grid-cols-3 gap-2">
              {[0, 1, 2].map((i) => (
                <Select
                  key={i}
                  aria-label={`Pre-fill account ${i + 1}`}
                  value={form.prefillAccountIds[i]}
                  onChange={(e) => setPrefill(i, e.target.value)}
                >
                  <option value="">— none —</option>
                  {accountOptions.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} – {a.name}
                    </option>
                  ))}
                </Select>
              ))}
            </div>
          </div>

          {/* Currency (multi-currency) */}
          {foreignCurrencies.length > 0 && (prefs.company.multiCurrencyEnabled || !!form.currency) && (
            <div>
              <Label htmlFor="currency">Currency</Label>
              <Select
                id="currency"
                value={form.currency}
                onChange={(e) => setField('currency', e.target.value)}
              >
                <option value="">Home currency</option>
                {foreignCurrencies.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code} – {c.name}
                  </option>
                ))}
              </Select>
              <p className="text-xs text-navy/50 mt-1">
                Bills and checks for this vendor are entered in this currency. It can&apos;t be changed once
                the vendor has transactions.
              </p>
            </div>
          )}

          {/* Address (printed on checks & 1099s) */}
          <div className="space-y-2">
            <Label>Address</Label>
            <Input
              id="addrLine1"
              placeholder="Street address"
              value={form.addrLine1}
              onChange={(e) => setField('addrLine1', e.target.value)}
            />
            <Input
              id="addrLine2"
              placeholder="Suite / Unit (optional)"
              value={form.addrLine2}
              onChange={(e) => setField('addrLine2', e.target.value)}
            />
            <div className="grid grid-cols-6 gap-2">
              <Input
                className="col-span-3"
                placeholder="City"
                aria-label="City"
                value={form.addrCity}
                onChange={(e) => setField('addrCity', e.target.value)}
              />
              <Input
                className="col-span-1"
                placeholder="State"
                aria-label="State"
                value={form.addrState}
                onChange={(e) => setField('addrState', e.target.value)}
              />
              <Input
                className="col-span-2"
                placeholder="ZIP / Postal"
                aria-label="ZIP or postal code"
                value={form.addrZip}
                onChange={(e) => setField('addrZip', e.target.value)}
              />
            </div>
            <Input
              id="addrCountry"
              placeholder="Country (optional)"
              value={form.addrCountry}
              onChange={(e) => setField('addrCountry', e.target.value)}
            />
          </div>

          {/* 1099 Contractor & Tax ID */}
          <div className="space-y-3 rounded-lg border border-slate-200 px-4 py-3 bg-slate-50">
            <div className="flex items-center gap-3">
              <input
                id="is1099"
                type="checkbox"
                className="h-4 w-4 rounded border-slate-300 text-electric accent-electric cursor-pointer"
                checked={form.is1099}
                onChange={(e) => setField('is1099', e.target.checked)}
              />
              <div>
                <label
                  htmlFor="is1099"
                  className="text-sm font-medium text-navy cursor-pointer select-none"
                >
                  1099 Contractor
                </label>
                <p className="text-xs text-navy/50 mt-0.5">
                  Include this vendor in the year-end 1099 reports. With no accounts mapped on the 1099 report, payments
                  count as 1099-NEC Box 1; once accounts are mapped, only payments to a mapped account count, in its box.
                </p>
              </div>
            </div>
            <div>
              <Label htmlFor="taxId">Vendor Tax ID (EIN or SSN)</Label>
              <Input
                id="taxId"
                placeholder="XX-XXXXXXX or XXX-XX-XXXX"
                value={form.taxId}
                onChange={(e) => setField('taxId', e.target.value)}
              />
              <p className="text-xs text-navy/50 mt-1">
                Used on year-end 1099-NEC / 1099-MISC forms.
              </p>
            </div>
          </div>

          <CustomFieldInputs
            names={customFieldNames}
            values={customValues}
            onChange={(name, value) => setCustomValues((prev) => ({ ...prev, [name]: value }))}
            idPrefix="vendor-cf"
          />

          {/* Notes */}
          <div>
            <Label htmlFor="notes">Notes</Label>
            <textarea
              id="notes"
              rows={3}
              placeholder="Internal notes about this vendor…"
              value={form.notes}
              onChange={(e) => setField('notes', e.target.value)}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-navy outline-none focus:border-electric focus:ring-2 focus:ring-electric/30 placeholder:text-navy/30 resize-none"
            />
          </div>
          {editingVendor && <EntityNotes entityType="vendor" entityId={editingVendor.id} />}
          {editingVendor && <AttachmentPanel entityType="vendor" entityId={editingVendor.id} />}
        </div>
      </Modal>

      {/* ---- Deactivate Confirm ---- */}
      <ConfirmDialog
        open={!!deactivateTarget}
        title="Deactivate Vendor"
        message={
          <>
            Are you sure you want to deactivate{' '}
            <strong>{deactivateTarget?.displayName}</strong>? The vendor will be hidden
            from active lists but existing bills and expenses will be preserved. To bring it
            back later, tick Show inactive and click Make Active.
          </>
        }
        confirmLabel="Deactivate"
        tone="danger"
        loading={deactivating}
        onConfirm={handleDeactivate}
        onClose={() => setDeactivateTarget(null)}
      />
    </main>
  );
}

export default function VendorsPage() {
  return (
    <Suspense fallback={null}>
      <VendorsPageContent />
    </Suspense>
  );
}
