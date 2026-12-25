'use client';

/**
 * Report settings & filters for the standard report viewer (QB "Customize Report → Display /
 * Filters"): dates, columns, comparison, and the detail filters — account, name, transaction
 * type, amount range, cleared status, class, memo, number — plus sort-by and total-by.
 * Only the controls the report declares (lib/reports/catalog.ts) are shown.
 */
import { useEffect, useState } from 'react';
import { AmountInput, Input, Label, Select } from '@/components/ui';
import { Help } from '@/components/Help';
import { api } from '@/lib/client';
import { usePreferences } from '@/lib/usePreferences';
import { resolveClientDateMacro } from '@/lib/reports/dates';
import type { ReportControl } from '@/lib/reports/catalog';

export type Params = Record<string, string>;

interface Option {
  id: string;
  name: string;
}

export interface FilterOptions {
  accounts: (Option & { section: string })[];
  customers: Option[];
  vendors: Option[];
  classes: Option[];
  items: Option[];
  employees: Option[];
  jobs: Option[];
  budgets: (Option & { fiscalYear: number; kind: string; isForecast: boolean })[];
  vehicles: string[];
  /** B4: Customer / Vendor / Job Type lists ("Parent:Child" names). */
  customerTypes?: Option[];
  vendorTypes?: Option[];
  jobTypes?: Option[];
  reps?: Option[];
  sites?: Option[];
}

const NEEDS_OPTIONS: ReportControl[] = ['account', 'customer', 'vendor', 'class', 'item', 'employee', 'job', 'budget', 'vehicle', 'rep', 'site', 'customerType', 'vendorType', 'jobType'];

/**
 * How long one load of the filter lists is shared. Long enough for the several filter rows of one
 * screen, short enough that a customer, vendor, account or class added a moment ago is in the
 * lists the next time a report or Find (Ctrl+F) opens — they used to stay missing until a reload.
 */
export const FILTER_OPTIONS_TTL_MS = 5_000;

let cache: { at: number; promise: Promise<FilterOptions> } | null = null;
export function loadFilterOptions(now: number = Date.now()): Promise<FilterOptions> {
  if (!cache || now - cache.at > FILTER_OPTIONS_TTL_MS || now < cache.at) {
    const promise: Promise<FilterOptions> = api.get<FilterOptions>('/api/reports/filter-options').catch((e) => {
      if (cache?.promise === promise) cache = null;
      throw e;
    });
    cache = { at: now, promise };
  }
  return cache.promise;
}

export const TXN_TYPES: [string, string][] = [
  ['invoice', 'Invoice'],
  ['payment', 'Payment'],
  ['sales_receipt', 'Sales Receipt'],
  ['credit_memo', 'Credit Memo'],
  ['refund', 'Refund'],
  ['bill', 'Bill'],
  ['bill_payment', 'Bill Payment'],
  ['bill_credit', 'Bill Credit'],
  ['check', 'Check / Expense'],
  ['deposit', 'Deposit'],
  ['transfer', 'Transfer'],
  ['paycheck', 'Paycheck'],
  ['journal', 'General Journal'],
  ['inventory', 'Inventory Adjustment'],
  ['item_receipt', 'Item Receipt'],
  ['build_assembly', 'Build Assembly'],
  ['depreciation', 'Depreciation'],
  ['sales_tax_payment', 'Sales Tax Payment'],
  ['cc_payment', 'Credit Card Payment'],
  ['expense_report', 'Expense Report'],
  ['opening_balance', 'Opening Balance'],
  ['other', 'Other'],
];

/** Relative date ranges — saved with memorized reports so they always run for the current period. */
export const DATE_CHOICES: [string, string][] = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['this_week', 'This week'],
  ['this_week_to_date', 'This week to date'],
  ['last_week', 'Last week'],
  ['this_month', 'This month'],
  ['this_month_to_date', 'This month to date'],
  ['last_month', 'Last month'],
  ['last_month_to_date', 'Last month to date'],
  ['this_quarter', 'This quarter'],
  ['this_quarter_to_date', 'This quarter to date'],
  ['last_quarter', 'Last quarter'],
  ['last_quarter_to_date', 'Last quarter to date'],
  ['this_year', 'This calendar year'],
  ['this_year_to_date', 'This calendar year to date'],
  ['last_year', 'Last calendar year'],
  ['this_fiscal_year', 'This fiscal year'],
  ['this_fiscal_year_to_date', 'This fiscal year to date'],
  ['last_fiscal_year', 'Last fiscal year'],
  ['last_fiscal_year_to_date', 'Last fiscal year to date'],
  ['all', 'All dates'],
];
const AS_OF_CHOICES = [
  'today', 'yesterday', 'last_week', 'this_month', 'last_month', 'this_quarter', 'last_quarter',
  'this_year', 'last_year', 'this_fiscal_year', 'last_fiscal_year',
];

function Field({ id, label, children }: { id: string; label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="min-w-[10rem]">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

export default function ReportFilters({
  controls,
  params,
  onChange,
  onApply,
  defaults,
  showAdvanced,
}: {
  controls: ReportControl[];
  params: Params;
  onChange: (p: Params) => void;
  /** Optional immediate-run callback used by discrete dropdown presets (Dates, Columns, Compare, Sort, Total by…). */
  onApply?: (p: Params) => void;
  /** Report catalog defaults so clearing back to "Total only" / "Nothing" stores an explicit override instead of snapping back. */
  defaults?: Record<string, string>;
  showAdvanced: boolean;
}) {
  const [opts, setOpts] = useState<FilterOptions | null>(null);
  const prefs = usePreferences();
  // A1 (prefsperms): "Use class tracking" off hides the Class filter and "Total by Class".
  const classOn = prefs.company.classTrackingEnabled;
  const resolvedDates = params.dates ? resolveClientDateMacro(params.dates, prefs.today, prefs.company.fiscalYearEnd) : null;
  const has = (c: ReportControl) => controls.includes(c);
  useEffect(() => {
    if (controls.some((c) => NEEDS_OPTIONS.includes(c))) {
      loadFilterOptions()
        .then(setOpts)
        .catch(() => setOpts(null));
    }
  }, [controls]);
  const commit = (next: Params, autoRun = false) => {
    onChange(next);
    if (autoRun) onApply?.(next);
  };
  const set = (k: string, v: string, autoRun = false) => {
    const next = { ...params };
    if (v) next[k] = v;
    else delete next[k];
    commit(next, autoRun);
  };
  const pick = (k: string, label: string, list: Option[] | undefined, help?: React.ReactNode, autoRun = false) =>
    list && (
      <Field id={`rf-${k}`} label={<>{label}{help}</>}>
        <Select id={`rf-${k}`} value={params[k] ?? ''} onChange={(e) => set(k, e.target.value, autoRun)}>
          <option value="">All</option>
          {list.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </Select>
      </Field>
    );

  const setDate = (k: string, v: string) => {
    const next = { ...params };
    if (next.dates && resolvedDates) {
      // Switching from a relative preset by editing From or To preserves the untouched endpoint.
      if (k === 'from' && !next.to && resolvedDates.to) next.to = resolvedDates.to;
      if (k === 'to' && !next.from && resolvedDates.from) next.from = resolvedDates.from;
    }
    delete next.dates;
    if (v) next[k] = v;
    else delete next[k];
    onChange(next);
  };
  const basic = (
    <>
      {(has('range') || has('optionalRange') || has('asOf')) && (
        <Field id="rf-dates" label="Dates">
          <Select
            id="rf-dates"
            value={params.dates ?? ''}
            onChange={(e) => {
              const next = { ...params };
              if (e.target.value) {
                next.dates = e.target.value;
                delete next.from;
                delete next.to;
                delete next.asOf;
                commit(next, true);
              } else {
                delete next.dates;
                onChange(next);
              }
            }}
          >
            <option value="">Custom</option>
            {DATE_CHOICES.filter(([k]) => !has('asOf') || has('range') || AS_OF_CHOICES.includes(k)).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {(has('range') || has('optionalRange')) && (
        <>
          <Field id="rf-from" label="From">
            <Input
              id="rf-from"
              type="date"
              value={params.from ?? resolvedDates?.from ?? ''}
              onChange={(e) => setDate('from', e.target.value)}
            />
          </Field>
          <Field id="rf-to" label="To">
            <Input
              id="rf-to"
              type="date"
              value={params.to ?? resolvedDates?.to ?? ''}
              onChange={(e) => setDate('to', e.target.value)}
            />
          </Field>
        </>
      )}
      {has('asOf') && (
        <Field id="rf-asof" label="As of">
          <Input
            id="rf-asof"
            type="date"
            value={params.asOf ?? resolvedDates?.to ?? ''}
            onChange={(e) => setDate('asOf', e.target.value)}
          />
        </Field>
      )}
      {has('budget') && opts && (
        <Field id="rf-budget" label="Budget / forecast">
          <Select id="rf-budget" value={params.budgetId ?? ''} onChange={(e) => set('budgetId', e.target.value, true)}>
            <option value="">Choose…</option>
            {opts.budgets.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} (FY{b.fiscalYear}{b.isForecast ? ', forecast' : ''}{b.kind === 'balance_sheet' ? ', balance sheet' : ''})
              </option>
            ))}
          </Select>
        </Field>
      )}
      {has('periodColumns') && (
        <Field id="rf-cols" label="Columns">
          <Select
            id="rf-cols"
            value={params.columns ?? 'total'}
            onChange={(e) => {
              const v = e.target.value;
              // Keep explicit "total" when the report defaults to month/quarter/year so it does not snap back.
              const stored = v === 'total' && !defaults?.columns ? '' : v;
              set('columns', stored, true);
            }}
          >
            <option value="total">Total only</option>
            <option value="month">Month</option>
            <option value="quarter">Quarter</option>
            <option value="year">Year</option>
          </Select>
        </Field>
      )}
      {has('compare') && (
        <Field id="rf-compare" label="Compare with">
          <Select
            id="rf-compare"
            value={params.compare === 'none' ? '' : (params.compare ?? '')}
            onChange={(e) => {
              const v = e.target.value;
              // Keep explicit "none" when the report defaults to prev_year so it does not snap back.
              const stored = v === '' && defaults?.compare ? 'none' : v;
              set('compare', stored, true);
            }}
          >
            <option value="">Nothing</option>
            <option value="prev_period">Previous period</option>
            <option value="prev_year">Previous year</option>
          </Select>
        </Field>
      )}
      {has('compare') && has('asOf') && params.compare && params.compare !== 'none' && (
        <Field id="rf-prior" label="Compare to date">
          <Input id="rf-prior" type="date" value={params.priorAsOf ?? ''} onChange={(e) => set('priorAsOf', e.target.value)} />
        </Field>
      )}
      {has('view') && (
        <Field id="rf-view" label="Show">
          <Select id="rf-view" value={params.view ?? 'summary'} onChange={(e) => set('view', e.target.value === 'summary' ? '' : e.target.value, true)}>
            <option value="summary">Summary</option>
            <option value="detail">Detail</option>
          </Select>
        </Field>
      )}
      {has('aging') && (
        <>
          <Field id="rf-interval" label="Interval (days)">
            <Input id="rf-interval" inputMode="numeric" placeholder="30" value={params.interval ?? ''} onChange={(e) => set('interval', e.target.value.replace(/[^0-9]/g, ''))} />
          </Field>
          <Field id="rf-through" label="Through (days past due)">
            <Input id="rf-through" inputMode="numeric" placeholder="90" value={params.through ?? ''} onChange={(e) => set('through', e.target.value.replace(/[^0-9]/g, ''))} />
          </Field>
          <Field id="rf-agefrom" label="Age from">
            <Select id="rf-agefrom" value={params.agingFrom ?? ''} onChange={(e) => set('agingFrom', e.target.value, true)}>
              <option value="">Preference setting</option>
              <option value="due_date">Due date</option>
              <option value="transaction_date">Transaction date</option>
            </Select>
          </Field>
        </>
      )}
      {has('overdue') && (
        <Field id="rf-overdays" label="More than (days past due)">
          <Input id="rf-overdays" inputMode="numeric" placeholder="Any" value={params.overDays ?? ''} onChange={(e) => set('overDays', e.target.value.replace(/[^0-9]/g, ''))} />
        </Field>
      )}
      {has('period') && (
        <Field id="rf-period" label="Periods">
          <Select id="rf-period" value={params.period ?? ''} onChange={(e) => set('period', e.target.value, true)}>
            <option value="">Weeks</option>
            <option value="month">Months</option>
          </Select>
        </Field>
      )}
      {has('rep') && opts?.reps && (
        <Field id="rf-rep" label="Sales rep">
          <Select id="rf-rep" value={params.repId ?? ''} onChange={(e) => set('repId', e.target.value, true)}>
            <option value="">All</option>
            {opts.reps.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
            <option value="none">No sales rep</option>
          </Select>
        </Field>
      )}
      {has('site') && pick('siteId', 'Inventory site', opts?.sites, undefined, true)}
      {has('class') && (classOn || !!params.classId) && pick('classId', 'Class', opts?.classes, <Help term="class" />, true)}
      {has('customer') && pick('customerId', 'Customer:Job', opts?.customers, undefined, true)}
      {has('customerType') && pick('customerTypeId', 'Customer type', opts?.customerTypes ?? (opts ? [] : undefined), undefined, true)}
      {has('vendor') && pick('vendorId', 'Vendor', opts?.vendors, undefined, true)}
      {has('vendorType') && pick('vendorTypeId', 'Vendor type', opts?.vendorTypes ?? (opts ? [] : undefined), undefined, true)}
      {has('job') && pick('jobId', 'Job', opts?.jobs, undefined, true)}
      {has('jobType') && pick('jobTypeId', 'Job type', opts?.jobTypes ?? (opts ? [] : undefined), undefined, true)}
      {has('employee') && pick('employeeId', 'Employee', opts?.employees, undefined, true)}
      {has('item') && pick('itemId', 'Item', opts?.items, undefined, true)}
      {has('vehicle') && opts && (
        <Field id="rf-vehicle" label="Vehicle">
          <Select id="rf-vehicle" value={params.vehicle ?? ''} onChange={(e) => set('vehicle', e.target.value, true)}>
            <option value="">All</option>
            {opts.vehicles.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </Select>
        </Field>
      )}
    </>
  );

  const advanced = showAdvanced && (
    <>
      {has('account') && pick('accountId', 'Account (incl. sub-accounts)', opts?.accounts, undefined, true)}
      {has('txnType') && (
        <Field id="rf-type" label="Transaction type">
          <Select id="rf-type" value={params.txnType ?? ''} onChange={(e) => set('txnType', e.target.value, true)}>
            <option value="">All</option>
            {TXN_TYPES.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {has('amount') && (
        <>
          <Field id="rf-amin" label="Amount from">
            <AmountInput id="rf-amin" placeholder="0.00" value={params.amountMin ?? ''} onChange={(e) => set('amountMin', e.target.value.trim())} />
          </Field>
          <Field id="rf-amax" label="Amount to">
            <AmountInput id="rf-amax" placeholder="any" value={params.amountMax ?? ''} onChange={(e) => set('amountMax', e.target.value.trim())} />
          </Field>
        </>
      )}
      {has('cleared') && (
        <Field id="rf-cleared" label={<>Cleared <Help term="reconcile" /></>}>
          <Select id="rf-cleared" value={params.cleared ?? ''} onChange={(e) => set('cleared', e.target.value, true)}>
            <option value="">Either</option>
            <option value="cleared">Cleared</option>
            <option value="uncleared">Not cleared</option>
          </Select>
        </Field>
      )}
      {has('memo') && (
        <Field id="rf-memo" label="Memo contains">
          <Input id="rf-memo" value={params.memo ?? ''} onChange={(e) => set('memo', e.target.value)} />
        </Field>
      )}
      {has('number') && (
        <Field id="rf-num" label="Number contains">
          <Input id="rf-num" value={params.number ?? ''} onChange={(e) => set('number', e.target.value)} />
        </Field>
      )}
      {has('sort') && (
        <>
          <Field id="rf-sort" label="Sort by">
            <Select id="rf-sort" value={params.sortBy ?? ''} onChange={(e) => set('sortBy', e.target.value, true)}>
              <option value="">Date</option>
              <option value="num">Number</option>
              <option value="name">Name</option>
              <option value="amount">Amount</option>
              <option value="account">Account</option>
              <option value="type">Type</option>
              <option value="memo">Memo</option>
            </Select>
          </Field>
          <Field id="rf-dir" label="Order">
            <Select id="rf-dir" value={params.sortDir ?? ''} onChange={(e) => set('sortDir', e.target.value, true)}>
              <option value="">Ascending</option>
              <option value="desc">Descending</option>
            </Select>
          </Field>
        </>
      )}
      {has('subtotal') && (
        <Field id="rf-total" label="Total by">
          <Select id="rf-total" value={params.subtotalBy ?? ''} onChange={(e) => set('subtotalBy', e.target.value, true)}>
            <option value="">Default</option>
            <option value="none">Nothing (flat list)</option>
            <option value="account">Account</option>
            <option value="name">Name</option>
            <option value="type">Transaction type</option>
            <option value="month">Month</option>
            {(classOn || params.subtotalBy === 'class') && <option value="class">Class</option>}
          </Select>
        </Field>
      )}
    </>
  );

  return (
    <div className="flex items-end gap-3 flex-wrap">
      {basic}
      {advanced}
    </div>
  );
}

/** True when the report has any filter beyond the basic settings row. */
export function hasAdvancedFilters(controls: ReportControl[]): boolean {
  return controls.some((c) => ['account', 'txnType', 'amount', 'cleared', 'memo', 'number', 'sort', 'subtotal'].includes(c));
}

const ADVANCED_PARAM_KEYS = ['accountId', 'accountIds', 'section', 'txnType', 'amountMin', 'amountMax', 'cleared', 'memo', 'number', 'sortBy', 'sortDir', 'subtotalBy'] as const;

/** Number of active filters hidden inside the "More filters" drawer. */
export function countActiveAdvancedFilters(params: Params): number {
  return ADVANCED_PARAM_KEYS.filter((k) => Boolean(params[k]) && params[k] !== 'any').length;
}

export interface ActiveFilterChip {
  key: string;
  label: string;
  value: string;
}

const TXN_TYPE_LABELS = new Map(TXN_TYPES);

/** Human-readable chips for active non-date report filters (account, payee, type, class, memo…). */
export function describeActiveFilters(params: Params, opts: FilterOptions | null): ActiveFilterChip[] {
  const chips: ActiveFilterChip[] = [];
  const nameOf = (list: Option[] | undefined, id: string) => list?.find((x) => x.id === id)?.name ?? 'Selected';
  if (params.accountId) chips.push({ key: 'accountId', label: 'Account', value: nameOf(opts?.accounts, params.accountId) });
  if (params.accountIds) chips.push({ key: 'accountIds', label: 'Accounts', value: `${params.accountIds.split(',').length} selected` });
  if (params.section) chips.push({ key: 'section', label: 'Section', value: params.section.replace(/_/g, ' ') });
  if (params.classId) chips.push({ key: 'classId', label: 'Class', value: nameOf(opts?.classes, params.classId) });
  if (params.customerId) chips.push({ key: 'customerId', label: 'Customer', value: nameOf(opts?.customers, params.customerId) });
  if (params.customerJobId) chips.push({ key: 'customerJobId', label: 'Customer:Job', value: nameOf(opts?.customers, params.customerJobId) });
  if (params.customerTypeId) chips.push({ key: 'customerTypeId', label: 'Customer type', value: nameOf(opts?.customerTypes, params.customerTypeId) });
  if (params.vendorId) chips.push({ key: 'vendorId', label: 'Vendor', value: nameOf(opts?.vendors, params.vendorId) });
  if (params.vendorTypeId) chips.push({ key: 'vendorTypeId', label: 'Vendor type', value: nameOf(opts?.vendorTypes, params.vendorTypeId) });
  if (params.jobId) chips.push({ key: 'jobId', label: 'Job', value: nameOf(opts?.jobs, params.jobId) });
  if (params.jobTypeId) chips.push({ key: 'jobTypeId', label: 'Job type', value: nameOf(opts?.jobTypes, params.jobTypeId) });
  if (params.employeeId) chips.push({ key: 'employeeId', label: 'Employee', value: nameOf(opts?.employees, params.employeeId) });
  if (params.itemId) chips.push({ key: 'itemId', label: 'Item', value: nameOf(opts?.items, params.itemId) });
  if (params.repId) chips.push({ key: 'repId', label: 'Sales rep', value: params.repId === 'none' ? 'No sales rep' : nameOf(opts?.reps, params.repId) });
  if (params.siteId) chips.push({ key: 'siteId', label: 'Site', value: nameOf(opts?.sites, params.siteId) });
  if (params.vehicle) chips.push({ key: 'vehicle', label: 'Vehicle', value: params.vehicle });
  if (params.txnType) chips.push({ key: 'txnType', label: 'Type', value: TXN_TYPE_LABELS.get(params.txnType) ?? params.txnType });
  if (params.amountMin) chips.push({ key: 'amountMin', label: 'Min amount', value: `$${params.amountMin}` });
  if (params.amountMax) chips.push({ key: 'amountMax', label: 'Max amount', value: `$${params.amountMax}` });
  if (params.cleared && params.cleared !== 'any') chips.push({ key: 'cleared', label: 'Cleared', value: params.cleared === 'cleared' ? 'Cleared' : 'Not cleared' });
  if (params.memo) chips.push({ key: 'memo', label: 'Memo', value: `“${params.memo}”` });
  if (params.number) chips.push({ key: 'number', label: 'Num', value: `“${params.number}”` });
  if (params.overDays) chips.push({ key: 'overDays', label: 'Past due', value: `>${params.overDays}d` });
  if (params.subtotalBy) chips.push({ key: 'subtotalBy', label: 'Total by', value: params.subtotalBy });
  if (params.sortBy) chips.push({ key: 'sortBy', label: 'Sort', value: `${params.sortBy}${params.sortDir === 'desc' ? ' ↓' : ''}` });
  return chips;
}
