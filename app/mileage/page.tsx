'use client';

import { Suspense, useEffect, useState } from 'react';
import { Car, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Input,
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
import { api, ApiError } from '@/lib/client';
import { todayISO } from '@/lib/dates';
import { irsMileageRateInfo } from '@/lib/services/mileageRates';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/utils';
import { useFocusParam } from '@/lib/useFocusParam';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MileageLog {
  id: string;
  employeeId?: string | null;
  customerId: string | null;
  jobId: string | null;
  date: string;
  miles: string;
  ratePerMile: string;
  amount: string;
  purpose: string | null;
  billable: boolean;
  customerName: string | null;
  jobName: string | null;
  /** 0102: the item a billable trip is billed as, and the invoice that billed it. */
  itemId?: string | null;
  itemName?: string | null;
  billedInvoiceId?: string | null;
  billedInvoiceNumber?: string | null;
  /** Vehicle list entry and odometer readings (filled into the form on Edit). */
  vehicleId?: string | null;
  vehicleName?: string | null;
  odometerStart?: string | null;
  odometerEnd?: string | null;
}

/** GET /api/items: an item a billable trip can be billed as (service, other charge, non-inventory). */
interface BillItem {
  id: string;
  name: string;
  type: string;
  salesPrice: string | null;
  isActive?: boolean;
}

/** Item types a trip can be billed as (lib/services/mileage.ts MILEAGE_ITEM_TYPES). */
const TRIP_ITEM_TYPES = new Set(['service', 'other_charge', 'non_inventory']);

interface MileageSummary {
  totalMiles: string;
  totalAmount: string;
  groups: Array<{
    customerId: string | null;
    customerName: string | null;
    jobId: string | null;
    jobName: string | null;
    totalMiles: string;
    totalAmount: string;
  }>;
}

interface Customer {
  id: string;
  displayName: string;
}

/** GET /api/jobs: a job under its customer (the Customer:Job of the trip). */
interface Job {
  id: string;
  name: string;
  customerId: string | null;
}

/** GET /api/employees: who drove. */
interface Employee {
  id: string;
  firstName: string;
  lastName: string;
  isActive?: boolean;
}

interface LogMilesForm {
  date: string;
  miles: string;
  ratePerMile: string;
  customerId: string;
  jobId: string;
  employeeId: string;
  purpose: string;
  billable: boolean;
  /** The item a billable trip is billed as. */
  itemId: string;
  vehicleId: string;
  odometerStart: string;
  odometerEnd: string;
}

/** Vehicle list entry (wave-2 lists). */
interface Vehicle {
  id: string;
  name: string;
}

const EMPTY_FORM: LogMilesForm = {
  // date is set fresh each time the modal opens (see openLogModal) so a long-running
  // session never defaults to a stale day.
  date: '',
  miles: '',
  // Blank = the IRS business rate for the trip's year (the server fills it in; shown as the placeholder).
  ratePerMile: '',
  customerId: '',
  jobId: '',
  employeeId: '',
  purpose: '',
  billable: false,
  itemId: '',
  vehicleId: '',
  odometerStart: '',
  odometerEnd: '',
};

/** A decimal as the form shows it: '0.7600' → '0.76', '100.0' → '100'. */
const plainDecimal = (v: string | null | undefined) => (v == null || v === '' ? '' : String(parseFloat(v)));

/**
 * The Log Miles form filled from a saved trip (Edit). A rate equal to the IRS business rate for the
 * trip's date is shown blank, as it was most likely entered, so moving the trip to another date
 * takes that date's rate; any other rate is the one typed and stays.
 */
function formFromTrip(log: MileageLog): LogMilesForm {
  // Calendar days come as UTC midnight: the day is the first ten characters.
  const date = log.date.slice(0, 10);
  const irsRate = irsMileageRateInfo(date).rate;
  return {
    date,
    miles: plainDecimal(log.miles),
    ratePerMile: parseFloat(log.ratePerMile) === parseFloat(irsRate) ? '' : plainDecimal(log.ratePerMile),
    customerId: log.customerId ?? '',
    jobId: log.jobId ?? '',
    employeeId: log.employeeId ?? '',
    purpose: log.purpose ?? '',
    billable: log.billable,
    itemId: log.itemId ?? '',
    vehicleId: log.vehicleId ?? '',
    odometerStart: plainDecimal(log.odometerStart),
    odometerEnd: plainDecimal(log.odometerEnd),
  };
}

// ---------------------------------------------------------------------------
// Summary card
// ---------------------------------------------------------------------------

function SummaryCard({ summary }: { summary: MileageSummary | null }) {
  if (!summary) {
    return (
      <Card className="p-5 mb-6 flex items-center gap-6">
        <div className="animate-pulse h-10 w-64 bg-slate-100 rounded" />
      </Card>
    );
  }

  return (
    <Card className="p-5 mb-6">
      <div className="flex flex-wrap items-center gap-8">
        <div>
          <p className="text-xs font-semibold text-navy/50 uppercase tracking-wider mb-1">
            Total Miles
          </p>
          <p className="text-3xl font-bold text-navy">
            {parseFloat(summary.totalMiles).toLocaleString('en-US', {
              minimumFractionDigits: 1,
              maximumFractionDigits: 1,
            })}
          </p>
        </div>
        <div>
          <p className="text-xs font-semibold text-navy/50 uppercase tracking-wider mb-1">
            Total Deduction
          </p>
          <p className="text-3xl font-bold text-emerald">
            {formatCurrency(summary.totalAmount)}
          </p>
        </div>
        <div className="ml-auto text-sm text-navy/50">
          {summary.groups.length} group{summary.groups.length !== 1 ? 's' : ''}
        </div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Log Miles form
// ---------------------------------------------------------------------------

/**
 * What a blank rate means for the trip's date. Past the newest IRS rate Ironbooks has (a 2027 trip
 * before the 2027 rate is added) it says so, rather than calling the newest rate the trip year's.
 */
function rateHint(date: string): string {
  const info = irsMileageRateInfo(date || undefined);
  const rate = `$${info.rate}/mi, from ${formatDate(info.from, 'MMM d, yyyy')}`;
  if (info.outsideTable === 'after') {
    return `Ironbooks does not have the IRS business rate for ${info.tripYear} yet. Leave blank to use the newest rate it has (${rate}), or type the ${info.tripYear} rate.`;
  }
  if (info.outsideTable === 'before') {
    return `Ironbooks does not have the IRS business rate for ${info.tripYear}. Leave blank to use the oldest rate it has (${rate}), or type the ${info.tripYear} rate.`;
  }
  return `Leave blank for the IRS business rate on the trip's date ($${info.rate}/mi).`;
}

function LogMilesForm({
  form,
  customers,
  jobs,
  employees,
  vehicles,
  billItems,
  billedOn,
  onChange,
}: {
  form: LogMilesForm;
  customers: Customer[];
  jobs: Job[];
  employees: Employee[];
  vehicles: Vehicle[];
  billItems: BillItem[];
  /**
   * Editing a trip already billed: what billed it ("invoice 1042"). Its customer, job, miles,
   * item and Billable box are what the invoice line bills, so they are locked (the server refuses
   * a change too); the rest can still be corrected.
   */
  billedOn?: string | null;
  onChange: (field: keyof LogMilesForm, value: string | boolean) => void;
}) {
  const locked = !!billedOn;
  const customerName = new Map(customers.map((c) => [c.id, c.displayName]));
  // With a customer picked, that customer's jobs and the jobs of no customer (which go with any
  // customer, as the server allows); with none, every job under its customer.
  const jobChoices = form.customerId ? jobs.filter((j) => !j.customerId || j.customerId === form.customerId) : jobs;
  const jobLabel = (j: Job) =>
    !form.customerId && j.customerId && customerName.has(j.customerId) ? `${customerName.get(j.customerId)}: ${j.name}` : j.name;
  const activeEmployees = employees.filter((e) => e.isActive !== false || e.id === form.employeeId);
  // An edited trip keeps its item after the item is made inactive (the server allows that too).
  const itemChoices = billItems.filter((it) => it.isActive !== false || it.id === form.itemId);
  return (
    <div className="flex flex-col gap-4">
      {locked && (
        <p className="text-xs text-navy/70 bg-slate-50 rounded px-3 py-2" data-mileage-billed-lock>
          This trip is billed on {billedOn}, so its customer, job, miles, item and Billable box
          can&apos;t change. Remove it from that invoice (or void the invoice) to change them.
        </p>
      )}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="ml-date">Date *</Label>
          <Input
            id="ml-date"
            type="date"
            autoFocus
            value={form.date}
            onChange={(e) => onChange('date', e.target.value)}
            required
          />
        </div>
        <div>
          <Label htmlFor="ml-miles">Miles *</Label>
          <Input
            id="ml-miles"
            type="number"
            min="0.01"
            step="0.01"
            placeholder="e.g. 45.2"
            value={form.miles}
            onChange={(e) => onChange('miles', e.target.value)}
            disabled={locked}
            required
          />
        </div>
      </div>
      <div>
        <Label htmlFor="ml-rate">Rate per Mile ($/mi)</Label>
        <Input
          id="ml-rate"
          type="number"
          min="0"
          step="0.0001"
          placeholder={irsMileageRateInfo(form.date || undefined).rate}
          value={form.ratePerMile}
          onChange={(e) => onChange('ratePerMile', e.target.value)}
        />
        <p className="text-xs text-navy/40 mt-1" data-mileage-rate-hint>
          {rateHint(form.date)}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="ml-customer">Customer (optional)</Label>
          <Select
            id="ml-customer"
            value={form.customerId}
            disabled={locked}
            onChange={(e) => {
              onChange('customerId', e.target.value);
              // A job of another customer does not go with the new customer.
              const job = jobs.find((j) => j.id === form.jobId);
              if (job && job.customerId && job.customerId !== e.target.value) onChange('jobId', '');
            }}
          >
            <option value="">-- None --</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.displayName}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="ml-job">Job (optional)</Label>
          <Select
            id="ml-job"
            value={form.jobId}
            disabled={locked}
            onChange={(e) => {
              onChange('jobId', e.target.value);
              // A job picked with no customer brings its customer (the server does the same).
              const job = jobs.find((j) => j.id === e.target.value);
              if (job?.customerId && !form.customerId && customerName.has(job.customerId)) onChange('customerId', job.customerId);
            }}
          >
            <option value="">-- None --</option>
            {jobChoices.map((j) => (
              <option key={j.id} value={j.id}>
                {jobLabel(j)}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <div>
        <Label htmlFor="ml-employee">Driver (optional)</Label>
        <Select id="ml-employee" value={form.employeeId} onChange={(e) => onChange('employeeId', e.target.value)}>
          <option value="">-- None --</option>
          {activeEmployees.map((e) => (
            <option key={e.id} value={e.id}>
              {`${e.firstName} ${e.lastName}`.trim()}
            </option>
          ))}
        </Select>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <div>
          <Label htmlFor="ml-vehicle">Vehicle</Label>
          <Select id="ml-vehicle" value={form.vehicleId} onChange={(e) => onChange('vehicleId', e.target.value)}>
            <option value="">-- None --</option>
            {vehicles.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="ml-odo-start">Odometer start</Label>
          <Input
            id="ml-odo-start"
            type="number"
            min="0"
            step="0.1"
            value={form.odometerStart}
            onChange={(e) => {
              onChange('odometerStart', e.target.value);
              const end = parseFloat(form.odometerEnd);
              const start = parseFloat(e.target.value);
              // A billed trip keeps its miles: the readings must still add up to them.
              if (!locked && !Number.isNaN(end) && !Number.isNaN(start) && end >= start) onChange('miles', (end - start).toFixed(1));
            }}
          />
        </div>
        <div>
          <Label htmlFor="ml-odo-end">Odometer end</Label>
          <Input
            id="ml-odo-end"
            type="number"
            min="0"
            step="0.1"
            value={form.odometerEnd}
            onChange={(e) => {
              onChange('odometerEnd', e.target.value);
              const start = parseFloat(form.odometerStart);
              const end = parseFloat(e.target.value);
              if (!locked && !Number.isNaN(end) && !Number.isNaN(start) && end >= start) onChange('miles', (end - start).toFixed(1));
            }}
          />
        </div>
      </div>
      <div>
        <Label htmlFor="ml-purpose">Purpose</Label>
        <Input
          id="ml-purpose"
          placeholder="e.g. Client site visit"
          value={form.purpose}
          onChange={(e) => onChange('purpose', e.target.value)}
        />
      </div>
      <label className="flex items-center gap-2 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={form.billable}
          onChange={(e) => onChange('billable', e.target.checked)}
          disabled={locked}
          className="rounded border-slate-300 text-electric focus:ring-electric/40"
        />
        <span className="text-sm text-navy/70">Billable to customer</span>
      </label>
      {form.billable && (
        <div>
          <Label htmlFor="ml-item">Item *</Label>
          <Select id="ml-item" value={form.itemId} disabled={locked} onChange={(e) => onChange('itemId', e.target.value)}>
            <option value="">-- Pick the item it is billed as --</option>
            {itemChoices.map((it) => (
              <option key={it.id} value={it.id}>
                {it.name}
                {it.salesPrice ? ` (${formatCurrency(it.salesPrice)}/mi)` : ''}
                {it.isActive === false ? ' (inactive)' : ''}
              </option>
            ))}
          </Select>
        </div>
      )}
      <p className="text-xs text-navy/40 -mt-2" data-mileage-billable-hint>
        A billable trip appears under Add billable time &amp; costs on the customer&apos;s next invoice,
        billed as its item: the miles times the item&apos;s price, to the item&apos;s income account. The
        rate per mile above is your deduction rate, not what the customer is charged.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function MileagePage() {
  // useFocusParam reads the URL (useSearchParams), which needs a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <MileagePageContent />
    </Suspense>
  );
}

function MileagePageContent() {
  const [logs, setLogs] = useState<MileageLog[]>([]);
  const [summary, setSummary] = useState<MileageSummary | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  // Whether the Vehicle list loaded: only then is a trip's vehicle missing from it an inactive one.
  const [vehiclesLoaded, setVehiclesLoaded] = useState(false);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [billItems, setBillItems] = useState<BillItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Items a billable trip can be billed as (optional: a role without the Item List still logs
    // its trips; the server checks the item anyway). Inactive ones are kept for an edited trip that
    // already names one; the form offers only active items otherwise.
    api
      .get<{ items: BillItem[] }>('/api/items?includeInactive=true')
      .then((r) => setBillItems((r.items ?? []).filter((i) => TRIP_ITEM_TYPES.has(i.type))))
      .catch(() => setBillItems([]));
    api
      .get<{ entries: Vehicle[] }>('/api/lists/vehicles')
      .then((d) => {
        setVehicles(d.entries);
        setVehiclesLoaded(true);
      })
      .catch(() => {
        /* the Vehicle list is optional */
      });
    // Jobs and employees are optional too: a role with Mileage but no Customer Center or payroll
    // access still logs its trips, just without those pickers filled.
    api
      .get<Job[]>('/api/jobs')
      .then((d) => setJobs(Array.isArray(d) ? d : []))
      .catch(() => setJobs([]));
    api
      .get<Employee[]>('/api/employees?includeInactive=true')
      .then((d) => setEmployees(Array.isArray(d) ? d : []))
      .catch(() => setEmployees([]));
  }, []);

  // Log modal
  const [logOpen, setLogOpen] = useState(false);
  const [logForm, setLogForm] = useState<LogMilesForm>(EMPTY_FORM);
  const [logSaving, setLogSaving] = useState(false);
  /** The trip the form is editing (null: Log Miles makes a new one). */
  const [editing, setEditing] = useState<MileageLog | null>(null);

  // Delete confirm
  const [deleteTarget, setDeleteTarget] = useState<MileageLog | null>(null);
  const [deleting, setDeleting] = useState(false);

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------

  async function fetchAll() {
    setLoading(true);
    try {
      const [logsData, summaryData, custData] = await Promise.all([
        api.get<MileageLog[]>('/api/mileage'),
        api.get<MileageSummary>('/api/mileage?summary=true'),
        // Optional: a role with Mileage but no Customer Center still sees and logs its trips.
        api.get<Customer[]>('/api/customers').catch(() => [] as Customer[]),
      ]);
      setLogs(logsData);
      setSummary(summaryData);
      setCustomers(custData);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to load mileage data', 'danger');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------------------------------------------------------------------------
  // Log Miles
  // ---------------------------------------------------------------------------

  function openLogModal() {
    setEditing(null);
    setLogForm({ ...EMPTY_FORM, date: todayISO() });
    setLogOpen(true);
  }

  /** Edit a trip in the Log Miles form (a wrong trip used to have to be deleted and logged again). */
  function openEditModal(log: MileageLog) {
    setEditing(log);
    setLogForm(formFromTrip(log));
    setLogOpen(true);
  }

  // Report rows (Mileage by Job / Vehicle Detail, Unbilled Costs by Job) link here with
  // ?focus=<trip id>: highlight the trip and open it (a billed trip opens too, with its billing
  // fields locked, as its Edit button does).
  const [focusedId, setFocusedId] = useState<string | null>(null);
  useFocusParam(logs, loading, (log) => {
    setFocusedId(log.id);
    document.querySelector(`[data-mileage-row="${log.id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    openEditModal(log);
  });

  /** What billed the trip being edited ("invoice 1042"), or null when it is not billed. */
  const editingBilledOn = editing?.billedInvoiceId
    ? editing.billedInvoiceNumber
      ? `invoice ${editing.billedInvoiceNumber}`
      : 'an invoice'
    : null;

  function updateForm(field: keyof LogMilesForm, value: string | boolean) {
    setLogForm((prev) => ({ ...prev, [field]: value }));
  }

  async function handleLog() {
    if (!logForm.miles || parseFloat(logForm.miles) <= 0) {
      toast('Miles must be greater than zero', 'danger');
      return;
    }
    if (!logForm.date) {
      toast('Date is required', 'danger');
      return;
    }
    // A billable trip is billed to a customer as an item (QB Enter Vehicle Mileage).
    if (logForm.billable && !logForm.customerId) {
      toast('Pick the customer a billable trip is billed to.', 'danger');
      return;
    }
    if (logForm.billable && !logForm.itemId) {
      toast('Pick the item a billable trip is billed as.', 'danger');
      return;
    }
    setLogSaving(true);
    try {
      if (editing) {
        // Every field is sent, a cleared one as null (a field left out would keep its value). A
        // blank rate is null: the IRS business rate for the trip's (possibly new) date.
        const trip: Record<string, unknown> = {
          date: logForm.date,
          ratePerMile: logForm.ratePerMile ? parseFloat(logForm.ratePerMile) : null,
          employeeId: logForm.employeeId || null,
          purpose: logForm.purpose.trim() || null,
          vehicleId: logForm.vehicleId || null,
          odometerStart: logForm.odometerStart || null,
          odometerEnd: logForm.odometerEnd || null,
        };
        // A billed trip keeps what its invoice line bills; those fields are locked and not sent.
        if (!editing.billedInvoiceId) {
          Object.assign(trip, {
            miles: parseFloat(logForm.miles),
            customerId: logForm.customerId || null,
            jobId: logForm.jobId || null,
            billable: logForm.billable,
            itemId: logForm.billable ? logForm.itemId || null : null,
          });
        }
        await api.patch(`/api/mileage/${editing.id}`, trip);
        toast('Trip saved', 'success');
        setLogOpen(false);
        setEditing(null);
        await fetchAll();
        return;
      }
      await api.post('/api/mileage', {
        date: logForm.date,
        miles: parseFloat(logForm.miles),
        ratePerMile: logForm.ratePerMile ? parseFloat(logForm.ratePerMile) : undefined,
        customerId: logForm.customerId || undefined,
        jobId: logForm.jobId || undefined,
        employeeId: logForm.employeeId || undefined,
        purpose: logForm.purpose.trim() || undefined,
        billable: logForm.billable,
        itemId: logForm.billable ? logForm.itemId || undefined : undefined,
        vehicleId: logForm.vehicleId || undefined,
        odometerStart: logForm.odometerStart || undefined,
        odometerEnd: logForm.odometerEnd || undefined,
      });
      toast('Mileage logged', 'success');
      setLogOpen(false);
      await fetchAll();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : editing ? 'Failed to save the trip' : 'Failed to log mileage', 'danger');
    } finally {
      setLogSaving(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Delete
  // ---------------------------------------------------------------------------

  async function handleDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.del(`/api/mileage/${deleteTarget.id}`);
      toast('Mileage log deleted', 'success');
      setDeleteTarget(null);
      await fetchAll();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to delete log', 'danger');
    } finally {
      setDeleting(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function fmtDate(iso: string) {
    return formatDate(iso, 'MMM d, yyyy');
  }

  /** Names of the drivers (only when the employee list could be read). */
  const employeeName = new Map(employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]));

  function fmtMiles(m: string) {
    return parseFloat(m).toLocaleString('en-US', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Mileage"
        icon={Car}
        action={
          <Button data-shortcut="new" onClick={openLogModal}>
            <Plus className="h-4 w-4" />
            Log Miles
          </Button>
        }
      />

      {/* Summary card */}
      <SummaryCard summary={summary} />

      {/* Log table */}
      <Card>
        {loading ? (
          <div className="p-12 flex items-center justify-center gap-2 text-navy/40 text-sm">
            <Spinner className="h-4 w-4" /> Loading mileage logs...
          </div>
        ) : logs.length === 0 ? (
          <EmptyState
            icon={Car}
            title="No mileage logs yet"
            message="Log your business miles to track your deduction."
            action={
              <Button data-shortcut="new" onClick={openLogModal}>
                <Plus className="h-4 w-4" /> Log Miles
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>Customer</Th>
                <Th>Driver</Th>
                <Th>Purpose</Th>
                <Th numeric>Miles</Th>
                <Th numeric>Rate</Th>
                <Th numeric>Amount</Th>
                <Th>Billable</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {logs.map((log) => (
                <Tr key={log.id} data-mileage-row={log.id} className={log.id === focusedId ? 'bg-electric/10' : undefined}>
                  <Td className="text-navy/80 whitespace-nowrap">{fmtDate(log.date)}</Td>
                  <Td className="text-navy/70">
                    {log.customerName ? (
                      <span>
                        {log.customerName}
                        {log.jobName && (
                          <span className="text-navy/40 text-xs ml-1">/ {log.jobName}</span>
                        )}
                      </span>
                    ) : (
                      <span className="text-navy/30">—</span>
                    )}
                  </Td>
                  <Td className="text-navy/70">
                    {log.employeeId && employeeName.get(log.employeeId) ? (
                      employeeName.get(log.employeeId)
                    ) : (
                      <span className="text-navy/30">—</span>
                    )}
                  </Td>
                  <Td className="text-navy/70">{log.purpose ?? <span className="text-navy/30">—</span>}</Td>
                  <Td numeric className="text-navy">{fmtMiles(log.miles)}</Td>
                  <Td numeric className="text-navy/70">
                    ${parseFloat(log.ratePerMile).toFixed(4)}
                  </Td>
                  <Td numeric className="font-semibold text-navy">
                    {formatCurrency(log.amount)}
                  </Td>
                  <Td data-mileage-billing={log.id}>
                    {log.billedInvoiceId ? (
                      <Badge tone="success">
                        Billed{log.billedInvoiceNumber ? ` on invoice ${log.billedInvoiceNumber}` : ''}
                      </Badge>
                    ) : log.billable && log.itemId ? (
                      <span title={log.itemName ? `Billed as ${log.itemName}` : undefined}>
                        <Badge tone="info">Billable</Badge>
                      </span>
                    ) : log.billable ? (
                      <span title="No item: the trip is not offered on invoices. Edit it and pick the item it is billed as.">
                        <Badge tone="warning">Billable, no item</Badge>
                      </span>
                    ) : (
                      <Badge tone="neutral">Internal</Badge>
                    )}
                  </Td>
                  <Td className="text-right whitespace-nowrap">
                    {/* A billed trip can still be edited: its date, purpose, rate, driver, vehicle
                        and odometer readings (the billing fields are locked in the form). */}
                    <Button variant="ghost" size="sm" onClick={() => openEditModal(log)} data-mileage-edit={log.id}>
                      <Pencil className="h-3.5 w-3.5" />
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setDeleteTarget(log)}
                      className="text-red-500 hover:bg-red-50"
                      // A billed trip is what its invoice line bills (the server refuses it too).
                      disabled={!!log.billedInvoiceId}
                      title={log.billedInvoiceId ? 'Billed on an invoice: remove it from the invoice first' : 'Delete log'}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Delete
                    </Button>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* ---- Log Miles modal ---- */}
      <Modal
        open={logOpen}
        onClose={() => setLogOpen(false)}
        title={editing ? 'Edit Trip' : 'Log Miles'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setLogOpen(false)} disabled={logSaving}>
              Cancel
            </Button>
            <Button onClick={handleLog} loading={logSaving} data-shortcut="save">
              {editing ? 'Save' : 'Log Miles'}
            </Button>
          </>
        }
      >
        <LogMilesForm
          form={logForm}
          vehicles={
            // The Vehicle list leaves inactive vehicles out; an edited trip still shows its own. A
            // role that cannot read the list sees the trip's vehicle by name, not called inactive.
            editing?.vehicleId && !vehicles.some((v) => v.id === editing.vehicleId)
              ? [...vehicles, { id: editing.vehicleId, name: `${editing.vehicleName ?? 'Vehicle'}${vehiclesLoaded ? ' (inactive)' : ''}` }]
              : vehicles
          }
          customers={customers}
          jobs={jobs}
          employees={employees}
          billItems={billItems}
          billedOn={editingBilledOn}
          onChange={updateForm}
        />
      </Modal>

      {/* ---- Delete confirm ---- */}
      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete Mileage Log"
        message={
          <>
            Are you sure you want to delete this mileage log entry?{' '}
            {deleteTarget && (
              <>
                <strong className="text-navy">
                  {fmtMiles(deleteTarget.miles)} mi
                </strong>{' '}
                on{' '}
                <strong className="text-navy">{fmtDate(deleteTarget.date)}</strong>
                {deleteTarget.purpose ? ` — ${deleteTarget.purpose}` : ''}.
              </>
            )}{' '}
            This action cannot be undone.
          </>
        }
        confirmLabel="Yes, Delete"
        tone="danger"
        loading={deleting}
        onConfirm={handleDelete}
        onClose={() => setDeleteTarget(null)}
      />
    </main>
  );
}
