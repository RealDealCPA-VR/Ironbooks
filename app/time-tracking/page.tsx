'use client';

import { Suspense, useEffect, useMemo, useState, useCallback } from 'react';
import Link from 'next/link';
import { Timer, Plus } from 'lucide-react';
import {
  Button,
  Card,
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
  ConfirmDialog,
  EmptyState,
  Spinner,
  toast,
} from '@/components/ui';
import LoadFailed from '@/components/LoadFailed';
import { api, ApiError } from '@/lib/client';
import { todayISO } from '@/lib/dates';
import { formatCurrency, Money } from '@/lib/money';
import { formatDate } from '@/lib/utils';
import { useFocusParam } from '@/lib/useFocusParam';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Customer {
  id: string;
  displayName: string;
}

interface Employee {
  id: string;
  firstName: string;
  lastName: string;
  isActive: boolean;
}

/** GET /api/vendors: a vendor whose time (a subcontractor's) can be recorded. */
interface Vendor {
  id: string;
  displayName: string;
  isActive?: boolean;
}

/** GET /api/lists/other-names: an Other Names entry whose time can be recorded. */
interface OtherName {
  id: string;
  name: string;
  isActive?: boolean;
}

interface TimeEntry {
  id: string;
  customerId: string | null;
  employeeId: string | null;
  /** 0109: a vendor's (subcontractor's) or an other name's time instead of an employee's. */
  vendorId?: string | null;
  otherNameId?: string | null;
  jobId: string | null;
  serviceItemId: string | null;
  date: string;
  hours: string;
  billable: boolean;
  rate: string | null;
  description: string | null;
  invoicedInvoiceId: string | null;
  createdAt: string;
  /** B13: the hourly rate billing uses (typed rate > billing rate level > item price > 0). */
  billingRate?: string;
  billingAmount?: string;
  rateSource?: 'entry' | 'billing_rate_level' | 'item_price' | 'none';
  rateLevelName?: string | null;
}

interface ServiceItem {
  id: string;
  name: string;
  type: string;
  isActive?: boolean;
}

/** GET /api/jobs: a job under its customer (the Customer:Job field). */
interface Job {
  id: string;
  name: string;
  customerId: string | null;
  isActive?: boolean;
}

/** GET /api/billing-rate-levels/resolve — what an hour bills at when no rate is typed. */
interface ResolvedRate {
  rate: string | null;
  source: 'billing_rate_level' | 'item_price' | 'none';
  levelName: string | null;
}

/** Where a listed entry's rate came from, in plain words ("Senior rate", "item price"). */
function rateNote(e: TimeEntry): string | null {
  if (e.rateSource === 'billing_rate_level') return e.rateLevelName ? `${e.rateLevelName} rate` : 'billing rate level';
  if (e.rateSource === 'item_price') return 'item price';
  return null;
}

interface LogTimeForm {
  /**
   * QB timesheet Name: whose hours these are, as "employee:<id>", "vendor:<id>" or "other:<id>"
   * ('' = nobody). An employee's hours can be paid in a pay run; a vendor's or other name's
   * billing rate level prices their billable hours.
   */
  name: string;
  customerId: string;
  /** One of the customer's jobs (QB Customer:Job); '' = the customer itself. */
  jobId: string;
  /** Service item worked (prices the hour: billing rate level / item price). */
  serviceItemId: string;
  date: string;
  hours: string;
  rate: string;
  description: string;
  billable: boolean;
}

/** A blank Log Time form dated today (worked out each time: the app can stay open past midnight). */
const emptyForm = (): LogTimeForm => ({
  name: '',
  customerId: '',
  jobId: '',
  serviceItemId: '',
  date: todayISO(),
  hours: '',
  rate: '',
  description: '',
  billable: true,
});

/** Time paid on a paycheck carries a [payroll:<paycheckId>] marker in its description. */
const PAID_TAG_RE = /\s*\[payroll:[^\]\s]+\]/g;
const isPaidInPayroll = (e: TimeEntry) => /\[payroll:[^\]\s]+\]/.test(e.description ?? '');
/** The description people typed (the payroll mark is the server's: an edit keeps it). */
const descriptionText = (e: TimeEntry) => (e.description ?? '').replace(PAID_TAG_RE, '').trim();
const displayDescription = (e: TimeEntry) => descriptionText(e) || '—';

/** The Name field's value for a saved entry ("employee:<id>", "vendor:<id>", "other:<id>" or ''). */
const nameValueOf = (e: Pick<TimeEntry, 'employeeId' | 'vendorId' | 'otherNameId'>): string =>
  e.employeeId ? `employee:${e.employeeId}` : e.vendorId ? `vendor:${e.vendorId}` : e.otherNameId ? `other:${e.otherNameId}` : '';

/** The Name field's value as the three ids the server takes (the two not chosen are null). */
function nameIds(value: string): { employeeId: string | null; vendorId: string | null; otherNameId: string | null } {
  const [kind, id] = value.split(':');
  return {
    employeeId: kind === 'employee' ? id : null,
    vendorId: kind === 'vendor' ? id : null,
    otherNameId: kind === 'other' ? id : null,
  };
}

/** The Log Time form filled from a saved entry (Edit). */
const formFromEntry = (e: TimeEntry): LogTimeForm => ({
  name: nameValueOf(e),
  customerId: e.customerId ?? '',
  jobId: e.jobId ?? '',
  serviceItemId: e.serviceItemId ?? '',
  // Calendar days come as UTC midnight: the day is the first ten characters.
  date: (e.date ?? '').slice(0, 10),
  hours: e.hours ?? '',
  rate: e.rate ?? '',
  description: descriptionText(e),
  billable: e.billable,
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** What the entry bills (the server's hours x billing rate; else hours x typed rate, Decimal-safe). */
function entryAmount(entry: TimeEntry) {
  return entry.billingAmount != null ? Money.of(entry.billingAmount) : Money.mul(entry.hours, entry.rate ?? '0');
}

/** Group entries by customerId, returning only billable + uninvoiced ones */
function unbilledByCustomer(entries: TimeEntry[], customers: Customer[]) {
  const custMap = new Map(customers.map((c) => [c.id, c.displayName]));
  const groups = new Map<string, { name: string; total: ReturnType<typeof entryAmount> }>();

  for (const e of entries) {
    if (!e.billable || e.invoicedInvoiceId || !e.customerId) continue;
    const prev = groups.get(e.customerId);
    const amount = entryAmount(e);
    if (prev) {
      prev.total = prev.total.plus(amount);
    } else {
      groups.set(e.customerId, { name: custMap.get(e.customerId) ?? 'Customer', total: amount });
    }
  }
  return [...groups.entries()].map(([id, info]) => ({ id, ...info }));
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function TimeTrackingPage() {
  // useFocusParam reads the URL (useSearchParams), which needs a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <TimeTrackingPageContent />
    </Suspense>
  );
}

function TimeTrackingPageContent() {
  const [entries, setEntries] = useState<TimeEntry[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [otherNames, setOtherNames] = useState<OtherName[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [showLog, setShowLog] = useState(false);
  /** The entry the form is editing (null: Log Time makes a new one). */
  const [editing, setEditing] = useState<TimeEntry | null>(null);
  const [form, setForm] = useState<LogTimeForm>(emptyForm);
  const [saving, setSaving] = useState(false);
  const [billing, setBilling] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pendingBill, setPendingBill] = useState<string | null>(null);
  const [serviceItems, setServiceItems] = useState<ServiceItem[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [resolved, setResolved] = useState<ResolvedRate | null>(null);

  // Service items for the Log Time form (optional: a user without the items list still logs time).
  useEffect(() => {
    api
      .get<{ items: ServiceItem[] }>('/api/items')
      .then((r) => setServiceItems((r.items ?? []).filter((i) => i.type === 'service')))
      .catch(() => setServiceItems([]));
    // Jobs for the Customer:Job field and the list (optional, like the customers: a role without
    // the Customer Center still logs time, to a customer or none).
    api
      .get<Job[]>('/api/jobs?includeInactive=true')
      .then((r) => setJobs(Array.isArray(r) ? r : []))
      .catch(() => setJobs([]));
    // Vendors (subcontractors) and other names for the Name field (optional too: a role without
    // the Vendor Center or the lists still logs employee time).
    api
      .get<Vendor[]>('/api/vendors?includeInactive=true')
      .then((r) => setVendors(Array.isArray(r) ? r : []))
      .catch(() => setVendors([]));
    api
      .get<{ entries: OtherName[] }>('/api/lists/other-names?includeInactive=true')
      .then((r) => setOtherNames(r.entries ?? []))
      .catch(() => setOtherNames([]));
  }, []);

  // B13: what an hour of this item bills at for this person when no rate is typed.
  useEffect(() => {
    setResolved(null);
    if (!showLog || !form.serviceItemId) return;
    let live = true;
    const qs = new URLSearchParams({ itemId: form.serviceItemId });
    for (const [k, v] of Object.entries(nameIds(form.name))) if (v) qs.set(k, v);
    api
      .get<ResolvedRate>(`/api/billing-rate-levels/resolve?${qs}`)
      .then((r) => live && setResolved(r))
      .catch(() => live && setResolved(null));
    return () => {
      live = false;
    };
  }, [showLog, form.serviceItemId, form.name]);

  // Filters
  const [filterBillable, setFilterBillable] = useState<'all' | 'yes' | 'no'>('all');
  const [filterInvoiced, setFilterInvoiced] = useState<'all' | 'yes' | 'no'>('all');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const params = new URLSearchParams();
      if (filterBillable !== 'all') params.set('billable', filterBillable === 'yes' ? 'true' : 'false');
      if (filterInvoiced !== 'all') params.set('invoiced', filterInvoiced === 'yes' ? 'true' : 'false');
      // Customers are optional here, like employees below: the Time Tracking and Payroll Processor
      // roles may not see the Customer Center, and time can be logged with no customer.
      const [rows, custs] = await Promise.all([
        api.get<TimeEntry[]>(`/api/time-entries?${params}`),
        api.get<Customer[]>('/api/customers').catch(() => [] as Customer[]),
      ]);
      setEntries(rows);
      setCustomers(custs);
      // Employees are optional here (a user without payroll access can still log time).
      api
        .get<Employee[]>('/api/employees?includeInactive=true')
        .then(setEmployees)
        .catch(() => setEmployees([]));
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : 'Failed to load time entries';
      setLoadError(msg);
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }, [filterBillable, filterInvoiced]);

  useEffect(() => {
    load();
  }, [load]);

  // ---- Log Time ----

  function openLog() {
    setEditing(null);
    setForm(emptyForm());
    setShowLog(true);
  }

  function openEdit(entry: TimeEntry) {
    setEditing(entry);
    setForm(formFromEntry(entry));
    setShowLog(true);
  }

  function closeForm() {
    setShowLog(false);
    setEditing(null);
  }

  // Report rows (Time by Job / Name / Item Detail, Unbilled Costs by Job) link here with
  // ?focus=<entry id>: highlight the entry, and open it when it can still be changed (invoiced
  // time cannot, the same rule as its Edit button).
  const [focusedId, setFocusedId] = useState<string | null>(null);
  useFocusParam(entries, loading, (entry) => {
    setFocusedId(entry.id);
    document.querySelector(`[data-time-entry="${entry.id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (!entry.invoicedInvoiceId) openEdit(entry);
  });

  /** Time already paid on a paycheck keeps its hours, date and employee (the server refuses a change). */
  const paidLock = !!editing && isPaidInPayroll(editing);

  async function handleLogTime() {
    if (!form.date) { toast('Date is required', 'danger'); return; }
    if (!form.hours || parseFloat(form.hours) <= 0) { toast('Hours must be positive', 'danger'); return; }
    setSaving(true);
    const body = {
      ...nameIds(form.name),
      customerId: form.customerId || null,
      jobId: form.jobId || null,
      serviceItemId: form.serviceItemId || null,
      date: form.date,
      hours: form.hours,
      rate: form.rate ? form.rate : null,
      description: form.description || null,
      billable: form.billable,
    };
    try {
      if (editing) {
        // Paid time: only what the paycheck did not pay for is sent (not its name, date or hours).
        const { employeeId, vendorId, otherNameId, date, hours, ...rest } = body;
        await api.patch(
          `/api/time-entries/${editing.id}`,
          paidLock ? rest : { ...rest, employeeId, vendorId, otherNameId, date, hours },
        );
        toast('Time entry saved', 'success');
      } else {
        await api.post('/api/time-entries', body);
        toast('Time entry logged', 'success');
      }
      closeForm();
      setForm(emptyForm());
      load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : editing ? 'Failed to save the time entry' : 'Failed to log time', 'danger');
    } finally {
      setSaving(false);
    }
  }

  // ---- Delete ----

  async function handleDelete() {
    const id = pendingDelete;
    if (!id) return;
    setDeleting(true);
    try {
      await api.del(`/api/time-entries/${id}`);
      toast('Entry deleted', 'success');
      setPendingDelete(null);
      load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Failed to delete entry', 'danger');
    } finally {
      setDeleting(false);
    }
  }

  // ---- Bill to Invoice ----

  async function handleBill() {
    const customerId = pendingBill;
    if (!customerId) return;
    setBilling(customerId);
    try {
      const inv = await api.post<{ invoiceNumber: number; total: string }>(
        '/api/time-entries/bill',
        { customerId },
      );
      toast(`Invoice #${inv.invoiceNumber} created for ${formatCurrency(inv.total)}`, 'success');
      setPendingBill(null);
      load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Failed to create invoice', 'danger');
    } finally {
      setBilling(null);
    }
  }

  // ---- Customer name lookup ----

  const custMap = new Map(customers.map((c) => [c.id, c.displayName]));
  const empMap = new Map(employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`]));
  const vendorMap = new Map(vendors.map((v) => [v.id, v.displayName]));
  const otherMap = new Map(otherNames.map((o) => [o.id, o.name]));
  const jobMap = new Map(jobs.map((j) => [j.id, j]));

  /** Whose time a listed entry is: the employee, vendor or other name. */
  const nameLabel = (e: TimeEntry) =>
    (e.employeeId ? empMap.get(e.employeeId) : e.vendorId ? vendorMap.get(e.vendorId) : e.otherNameId ? otherMap.get(e.otherNameId) : undefined) ?? '—';

  /** "Customer" or "Customer:Job" for a listed entry. */
  const customerJobLabel = (e: TimeEntry) => {
    const job = e.jobId ? jobMap.get(e.jobId) : undefined;
    const cust = e.customerId ? custMap.get(e.customerId) : undefined;
    if (job) return cust ? `${cust}:${job.name}` : job.name;
    return cust ?? '—';
  };

  // QuickBooks' Customer:Job: each customer, then its jobs as "Customer:Job" (values "job:<id>").
  // Inactive jobs only when the entry being edited is on one.
  const pickableJob = (j: Job) => j.isActive !== false || j.id === form.jobId;
  const customerJobChoices = [
    ...customers.flatMap((c) => [
      { value: c.id, label: c.displayName },
      ...jobs.filter((j) => j.customerId === c.id && pickableJob(j)).map((j) => ({ value: `job:${j.id}`, label: `${c.displayName}:${j.name}` })),
    ]),
    ...jobs.filter((j) => !j.customerId && pickableJob(j)).map((j) => ({ value: `job:${j.id}`, label: j.name })),
  ];

  const unbilled = unbilledByCustomer(entries, customers);
  const visibleEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => {
      const who = (
        e.employeeId ? empMap.get(e.employeeId)
        : e.vendorId ? vendorMap.get(e.vendorId)
        : e.otherNameId ? otherMap.get(e.otherNameId)
        : ''
      ) ?? '';
      const job = e.jobId ? jobMap.get(e.jobId) : undefined;
      const cust = e.customerId ? custMap.get(e.customerId) : undefined;
      const custJob = job ? (cust ? `${cust}:${job.name}` : job.name) : (cust ?? '');
      return (
        who.toLowerCase().includes(q) ||
        custJob.toLowerCase().includes(q) ||
        descriptionText(e).toLowerCase().includes(q) ||
        (e.date ?? '').toLowerCase().includes(q)
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, search, customers, employees, vendors, otherNames, jobs]);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Time Tracking"
        icon={Timer}
        action={
          <Button data-shortcut="new" onClick={openLog}>
            <Plus className="h-4 w-4" />
            Log Time
          </Button>
        }
      />

      {/* Unbilled Summary Card */}
      {unbilled.length > 0 && (
        <Card className="mb-6 p-4">
          <h2 className="text-base font-semibold text-navy mb-3">Unbilled Billable Time by Customer</h2>
          <Table>
            <thead>
              <tr>
                <Th>Customer</Th>
                <Th numeric>Unbilled Amount</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {unbilled.map((g) => (
                <Tr key={g.id}>
                  <Td>{g.name}</Td>
                  <Td numeric>{formatCurrency(g.total)}</Td>
                  <Td numeric>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={billing === g.id}
                      onClick={() => setPendingBill(g.id)}
                    >
                      Create Invoice from Billable Time
                    </Button>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {/* Filters */}
      <Card className="mb-4 p-4 flex flex-wrap gap-4 items-end" data-filter-form="">
        <div className="flex-1 min-w-[200px] max-w-md">
          <Label htmlFor="time-search">Search</Label>
          <SearchInput
            id="time-search"
            aria-label="Search time entries"
            placeholder="Filter by name, customer:job, or description…"
            value={search}
            onChange={setSearch}
            containerClassName="max-w-none"
          />
        </div>
        <div>
          <Label>Billable</Label>
          <Select
            className="w-36"
            value={filterBillable}
            onChange={(e) => setFilterBillable(e.target.value as typeof filterBillable)}
          >
            <option value="all">All</option>
            <option value="yes">Billable only</option>
            <option value="no">Non-billable only</option>
          </Select>
        </div>
        <div>
          <Label>Invoiced</Label>
          <Select
            className="w-36"
            value={filterInvoiced}
            onChange={(e) => setFilterInvoiced(e.target.value as typeof filterInvoiced)}
          >
            <option value="all">All</option>
            <option value="no">Not yet invoiced</option>
            <option value="yes">Already invoiced</option>
          </Select>
        </div>
        {search && (
          <span className="text-xs text-navy/50 pb-2">
            Showing {visibleEntries.length} of {entries.length}
          </span>
        )}
      </Card>

      {/* Time Entries Table */}
      <Card className="p-4">
        {loading ? (
          <div className="flex items-center gap-2 text-navy/50 text-sm p-4">
            <Spinner className="h-4 w-4" /> Loading...
          </div>
        ) : loadError && entries.length === 0 ? (
          <LoadFailed message={loadError} onRetry={() => void load()} retrying={loading} />
        ) : entries.length === 0 ? (
          <EmptyState
            icon={Timer}
            title="No time entries yet"
            message="Log your first time entry to start tracking billable hours."
            action={
              <Button data-shortcut="new" onClick={openLog}>
                <Plus className="h-4 w-4" />
                Log Time
              </Button>
            }
          />
        ) : visibleEntries.length === 0 ? (
          <div className="py-10 text-center text-sm text-navy/50">
            No time entries match your filter.{' '}
            <button
              type="button"
              className="font-semibold text-electric hover:underline"
              onClick={() => setSearch('')}
            >
              Reset
            </button>
          </div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>Name</Th>
                <Th>Customer:Job</Th>
                <Th>Description</Th>
                <Th numeric>Hours</Th>
                <Th numeric>Rate</Th>
                <Th numeric>Amount</Th>
                <Th>Billable</Th>
                <Th>Status</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {visibleEntries.map((e) => (
                <Tr key={e.id} data-time-entry={e.id} className={e.id === focusedId ? 'bg-electric/10' : undefined}>
                  <Td>{e.date ? formatDate(e.date) : '—'}</Td>
                  <Td>{nameLabel(e)}</Td>
                  <Td>{customerJobLabel(e)}</Td>
                  <Td className="max-w-xs truncate">{displayDescription(e)}</Td>
                  <Td numeric>{parseFloat(e.hours).toFixed(2)}</Td>
                  <Td numeric>
                    {(e.billingRate ?? e.rate) && Number(e.billingRate ?? e.rate) > 0 ? (
                      <>
                        {formatCurrency(e.billingRate ?? e.rate ?? '0')}
                        {rateNote(e) && <div className="text-xs text-navy/50">{rateNote(e)}</div>}
                      </>
                    ) : (
                      '—'
                    )}
                  </Td>
                  <Td numeric>
                    {(e.billingRate ?? e.rate) && Number(e.billingRate ?? e.rate) > 0 ? formatCurrency(entryAmount(e)) : '—'}
                  </Td>
                  <Td>
                    {e.billable ? (
                      <Badge tone="info">Billable</Badge>
                    ) : (
                      <Badge tone="neutral">Non-billable</Badge>
                    )}
                  </Td>
                  <Td>
                    {e.invoicedInvoiceId ? (
                      <Link
                        href={`/invoices?focus=${e.invoicedInvoiceId}`}
                        className="inline-flex items-center hover:opacity-80 transition-opacity"
                        title="Open the linked invoice"
                      >
                        <Badge tone="success" className="underline decoration-emerald/50 underline-offset-2">Invoiced</Badge>
                      </Link>
                    ) : (
                      <Badge tone="warning">Unbilled</Badge>
                    )}
                    {isPaidInPayroll(e) && (
                      <Badge tone="neutral" className="ml-1">Paid in payroll</Badge>
                    )}
                  </Td>
                  <Td className="whitespace-nowrap">
                    {/* Invoiced time can't be changed (void the invoice first). Paid time can be
                        edited except its hours, date and employee, and not deleted (void the
                        paycheck first). */}
                    {!e.invoicedInvoiceId && (
                      <Button variant="ghost" size="sm" onClick={() => openEdit(e)}>
                        Edit
                      </Button>
                    )}
                    {!e.invoicedInvoiceId && !isPaidInPayroll(e) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-red-500 hover:bg-red-50"
                        onClick={() => setPendingDelete(e.id)}
                      >
                        Delete
                      </Button>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Log Time / Edit Time Entry Modal */}
      <Modal
        open={showLog}
        onClose={closeForm}
        title={editing ? 'Edit Time Entry' : 'Log Time'}
        footer={
          <>
            <Button variant="secondary" onClick={closeForm}>
              Cancel
            </Button>
            <Button type="submit" form="log-time-form" loading={saving} data-shortcut="save">
              {editing ? 'Save' : 'Log Time'}
            </Button>
          </>
        }
      >
        <form
          id="log-time-form"
          onSubmit={(e) => {
            e.preventDefault();
            handleLogTime();
          }}
          className="space-y-4"
        >
          {paidLock && (
            <p className="rounded-lg bg-navy/5 px-3 py-2 text-xs text-navy/70" role="note">
              This time was paid on a paycheck. Its employee, date and hours stay as paid until that paycheck is voided.
            </p>
          )}
          <div>
            <Label htmlFor="time-employee">Name</Label>
            <Select
              id="time-employee"
              autoFocus
              disabled={paidLock}
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            >
              <option value="">— No name —</option>
              {/* Inactive names only when the entry being edited is on one. */}
              <optgroup label="Employees">
                {employees
                  .filter((emp) => emp.isActive || `employee:${emp.id}` === form.name)
                  .map((emp) => (
                    <option key={emp.id} value={`employee:${emp.id}`}>
                      {emp.firstName} {emp.lastName}
                    </option>
                  ))}
              </optgroup>
              {vendors.length > 0 && (
                <optgroup label="Vendors (subcontractors)">
                  {vendors
                    .filter((v) => v.isActive !== false || `vendor:${v.id}` === form.name)
                    .map((v) => (
                      <option key={v.id} value={`vendor:${v.id}`}>
                        {v.displayName}
                      </option>
                    ))}
                </optgroup>
              )}
              {otherNames.length > 0 && (
                <optgroup label="Other names">
                  {otherNames
                    .filter((o) => o.isActive !== false || `other:${o.id}` === form.name)
                    .map((o) => (
                      <option key={o.id} value={`other:${o.id}`}>
                        {o.name}
                      </option>
                    ))}
                </optgroup>
              )}
            </Select>
            <p className="text-xs text-navy/50 mt-1">
              {form.name.startsWith('vendor:') || form.name.startsWith('other:')
                ? 'Their billing rate level prices these hours when you bill them. Payroll never pays them.'
                : 'Pick the employee to pay these hours in a pay run (Pull time).'}
            </p>
          </div>

          <div>
            <Label htmlFor="time-customer">Customer:Job</Label>
            <Select
              id="time-customer"
              value={form.jobId ? `job:${form.jobId}` : form.customerId}
              onChange={(e) => {
                const v = e.target.value;
                const job = v.startsWith('job:') ? jobMap.get(v.slice(4)) : undefined;
                // A job is that job's customer's time (the server checks the pair too).
                setForm((f) => (job ? { ...f, customerId: job.customerId ?? '', jobId: job.id } : { ...f, customerId: v, jobId: '' }));
              }}
            >
              <option value="">— No customer —</option>
              {customerJobChoices.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <Label htmlFor="time-item">Service item</Label>
            <Select
              id="time-item"
              value={form.serviceItemId}
              onChange={(e) => setForm((f) => ({ ...f, serviceItemId: e.target.value }))}
            >
              <option value="">— No service item —</option>
              {serviceItems
                .filter((it) => it.isActive !== false || it.id === form.serviceItemId)
                .map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.name}
                  </option>
                ))}
            </Select>
          </div>

          <div>
            <Label htmlFor="time-date">Date</Label>
            <Input
              id="time-date"
              type="date"
              disabled={paidLock}
              value={form.date}
              onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="time-hours">Hours</Label>
              <Input
                id="time-hours"
                type="number"
                min="0.25"
                step="0.25"
                placeholder="0.00"
                disabled={paidLock}
                value={form.hours}
                onChange={(e) => setForm((f) => ({ ...f, hours: e.target.value }))}
              />
            </div>
            <div>
              <Label htmlFor="time-rate">Rate ($/hr)</Label>
              <Input
                id="time-rate"
                type="number"
                min="0"
                step="0.01"
                placeholder="0.00"
                value={form.rate}
                onChange={(e) => setForm((f) => ({ ...f, rate: e.target.value }))}
              />
            </div>
          </div>

          {!form.rate && resolved?.rate && Number(resolved.rate) > 0 && (
            <p className="text-xs text-navy/60" role="status">
              Leave the rate blank to bill {formatCurrency(resolved.rate)}/hr
              {resolved.source === 'billing_rate_level'
                ? ` (${resolved.levelName ?? 'billing rate level'} rate)`
                : ' (the item’s price)'}
              .
            </p>
          )}

          {form.hours && (form.rate || (resolved?.rate && Number(resolved.rate) > 0)) && (
            <p className="text-sm text-navy/70">
              Amount:{' '}
              <span className="font-semibold">
                {formatCurrency(Money.mul(form.hours || '0', form.rate || resolved?.rate || '0'))}
              </span>
            </p>
          )}

          <div>
            <Label htmlFor="time-description">Description</Label>
            <Input
              id="time-description"
              placeholder="What did you work on?"
              value={form.description}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
            />
          </div>

          <div className="flex items-center gap-2">
            <input
              id="billable"
              type="checkbox"
              checked={form.billable}
              onChange={(e) => setForm((f) => ({ ...f, billable: e.target.checked }))}
              className="h-4 w-4 rounded border-slate-300 accent-electric"
            />
            <label htmlFor="billable" className="text-sm font-medium text-navy">
              Billable to customer
            </label>
          </div>
        </form>
      </Modal>

      {/* Confirmations */}
      <ConfirmDialog
        open={!!pendingDelete}
        title="Delete time entry?"
        message="This cannot be undone."
        confirmLabel="Delete"
        tone="danger"
        loading={deleting}
        onConfirm={handleDelete}
        onClose={() => setPendingDelete(null)}
      />
      <ConfirmDialog
        open={!!pendingBill}
        title="Create invoice from billable time?"
        message={`Create an invoice from all unbilled time for ${
          pendingBill ? (custMap.get(pendingBill) ?? 'this customer') : 'this customer'
        }?`}
        confirmLabel="Create Invoice"
        loading={!!pendingBill && billing === pendingBill}
        onConfirm={handleBill}
        onClose={() => setPendingBill(null)}
      />
    </main>
  );
}
