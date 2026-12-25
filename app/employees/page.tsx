'use client';

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import AttachmentPanel from '@/components/AttachmentPanel'; // J9 Doc Center
import LoadFailed from '@/components/LoadFailed';
import Link from 'next/link';
import {
  UserSquare, Plus, Play, KeyRound, Pencil, Ban, RotateCcw, MinusCircle,
  CalendarClock, ListChecks, Search, FileText, NotebookPen,
} from 'lucide-react';
import {
  Button,
  Card,
  Input,
  Select,
  Label,
  Badge,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  ConfirmDialog,
  EmptyState,
  Spinner,
  PageHeader,
  toast,
} from '@/components/ui';
import { quickReportHref } from '@/lib/shortcuts';
import { usePreferences } from '@/lib/usePreferences';
import { useFocusParam } from '@/lib/useFocusParam';
import { PAY_PERIODS_PER_YEAR, integratedAppAllowed } from '@/lib/preferences';
import { LEAVE_LINE_LABELS } from '@/lib/payrollLeave';
import { currentPortalAddresses, type PortalAddresses } from '@/lib/portalAddress';
import { api, ApiError } from '@/lib/client';
import { MIN_PASSWORD_LENGTH } from '@/lib/passwordPolicy';
import { formatCurrency } from '@/lib/money';
import { formatDate, todayISO } from '@/lib/dates';
import { EditPaycheckModal } from './EditPaycheckModal';
import { EntityNotes } from '@/components/lists/EntityNotes';
import {
  TAX_TRACKING_LABELS,
  trackingChoicesFor,
  type TaxTracking,
} from '@/lib/services/payrollTaxTracking';
import Decimal from 'decimal.js';
import {
  STATES,
  STATE_W4_FIELDS,
  stateInfo,
  type StateW4,
} from '@/lib/services/statePayrollTax';
import {
  MAX_LOCAL_TAXES,
  OTHER_LOCAL,
  describeLocalTax,
  localJurisdiction,
  localJurisdictionsFor,
  type LocalTaxSetup,
} from '@/lib/services/localPayrollTax';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface EmployeeAddress {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  zip?: string;
}

type FilingStatus = 'single' | 'married' | 'head_of_household';

/** employees.w4 — 2020+ Form W-4 Steps 1(c)-4, or pre-2020 allowances (formYear < 2020). */
interface EmployeeW4 {
  filingStatus?: FilingStatus;
  formYear?: number;
  step2Checkbox?: boolean;
  dependentsAmount?: string;
  otherIncome?: string;
  deductions?: string;
  extraWithholding?: string;
  allowances?: number;
  exempt?: boolean;
  /** Work state for state payroll taxes (SUI / SDI / state withholding). */
  state?: string;
  /** State withholding certificate (statePayrollTax.ts StateW4). */
  stateW4?: StateW4 | null;
  /** City / county income taxes withheld from pay (localPayrollTax.ts LocalTaxSetup). */
  localTaxes?: LocalTaxSetup[] | null;
  /** Legacy field from earlier versions (count of dependents, not used in the math). */
  dependents?: number;
}

interface WcCode {
  id: string;
  code: string;
  description: string | null;
  isActive: boolean;
}

interface Employee {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  payType: 'hourly' | 'salary' | 'commission';
  payRate: string;
  ssnLast4: string | null;
  w4: EmployeeW4 | null;
  address: EmployeeAddress | null;
  isActive: boolean;
  phone?: string | null;
  hireDate?: string | null;
  releaseDate?: string | null;
  workersCompCodeId?: string | null;
}

interface Paycheck {
  id: string;
  employeeId: string;
  payDate: string;
  periodStart: string | null;
  periodEnd: string | null;
  grossPay: string;
  totalTaxes: string;
  totalDeductions: string;
  netPay: string;
  postedEntryId: string | null;
  isVoid: boolean;
  ytdGross: string | null;
  ytdNet: string | null;
}

/** One local tax row on the employee form (blank jurisdiction = not chosen yet). */
interface LocalTaxRow {
  state: string;
  /** '' | a built-in place id | OTHER_LOCAL */
  jurisdiction: string;
  name: string;
  resident: boolean;
  percent: string;
  amountPerCheck: string;
  allowances: string;
}

interface EmployeeFormState {
  firstName: string;
  lastName: string;
  email: string;
  payType: 'hourly' | 'salary' | 'commission';
  payRate: string;
  // Payroll info (edit modal)
  ssn: string; // new entry only — existing value shown masked
  filingStatus: FilingStatus;
  /** '2020' = redesigned W-4 (2020 or later), '2019' = older form with allowances. */
  w4Version: '2020' | '2019';
  step2: string; // 'true' | ''
  dependentsAmount: string;
  otherIncome: string;
  w4Deductions: string;
  allowances: string;
  extraWithholding: string;
  exempt: string; // 'true' | ''
  workState: string;
  // State withholding (state W-4)
  stFiling: string;
  stAllow: string;
  stAddl: string;
  stDeps: string;
  stExtra: string;
  stExempt: string; // 'true' | ''
  stRate: string;
  stCoAllow: string;
  stCoCredit: string;
  stNjTable: string;
  stPct: string;
  stAmt: string;
  localTaxes: LocalTaxRow[];
  phone: string;
  hireDate: string;
  releaseDate: string;
  workersCompCodeId: string;
  addrLine1: string;
  addrLine2: string;
  addrCity: string;
  addrState: string;
  addrZip: string;
  isActive: boolean;
}

type EarningKind = 'regular' | 'overtime' | 'bonus' | 'commission' | 'sick' | 'vacation';

interface EarningRow {
  kind: EarningKind;
  hours: string;
  rate: string;
  amount: string;
  /** Earning payroll item: the wages post to its expense account ('' = the default account). */
  payrollItemId?: string;
}

interface PayrollLineInput {
  name: string;
  amount: string;
  /** Deduction rows only: payroll item providing GL mapping / pre-tax behavior. */
  payrollItemId?: string;
}

type PayrollItemKind = 'earning' | 'tax' | 'deduction' | 'employer_contribution' | 'garnishment';

interface PayrollItem {
  id: string;
  name: string;
  kind: PayrollItemKind;
  pretax: boolean;
  /** QB tax tracking type (lib/services/payrollTaxTracking.ts). */
  taxTracking: string | null;
  expenseAccountId: string | null;
  liabilityAccountId: string | null;
  calcBasis: 'fixed' | 'percent' | null;
  defaultRate: string | null;
  isActive: boolean;
}

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
}

interface PayrollItemFormState {
  name: string;
  kind: PayrollItemKind;
  pretax: boolean;
  taxTracking: string;
  expenseAccountId: string;
  liabilityAccountId: string;
  calcBasis: '' | 'fixed' | 'percent';
  defaultRate: string;
}

interface PayrollFormState {
  employeeId: string;
  payDate: string;
  periodStart: string;
  periodEnd: string;
  /** Pay periods per year (52 weekly, 26 biweekly, 24 semimonthly, 12 monthly) — drives withholding. */
  periodsPerYear: string;
  earnings: EarningRow[];
  /** Overrides of calculated taxes, keyed by TAX payroll item (never a typed name). */
  taxOverrides: TaxOverrideRow[];
  deductions: PayrollLineInput[];
}

interface TaxOverrideRow {
  payrollItemId: string;
  amount: string;
}

/** POST /api/payroll?preview=true — the server's calculation of the check. */
interface PaycheckPreview {
  grossPay: string;
  totalTaxes: string;
  totalDeductions: string;
  totalEmployerTaxes: string;
  netPay: string;
  wages: { gross: string; incomeTaxWages: string; ficaWages: string };
  lines: Array<{
    kind: string;
    name: string;
    amount: string;
    payrollItemId: string | null;
    taxTracking: string | null;
  }>;
  /** Calculation notes (state withholding not set up, nearest-year tables, local taxes). */
  notes?: string[];
}

// Leave accruals (GET/PUT /api/payroll/accruals)

interface AccrualBucket {
  rate: string | null;
  starting: string;
  accrued: string;
  /** Hours taken on Sick Pay / Vacation Pay lines. */
  used: string;
  balance: string;
}

interface AccrualRow {
  employeeId: string;
  hasPolicy: boolean;
  asOf: string | null;
  sick: AccrualBucket;
  vacation: AccrualBucket;
}

interface AccrualFormState {
  sickRate: string;
  vacRate: string;
  sickBalance: string;
  vacBalance: string;
  asOf: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const EMPTY_EMPLOYEE_FORM: EmployeeFormState = {
  firstName: '',
  lastName: '',
  email: '',
  payType: 'salary',
  payRate: '',
  ssn: '',
  filingStatus: 'single',
  w4Version: '2020',
  step2: '',
  dependentsAmount: '',
  otherIncome: '',
  w4Deductions: '',
  allowances: '',
  extraWithholding: '',
  exempt: '',
  workState: '',
  stFiling: '',
  stAllow: '',
  stAddl: '',
  stDeps: '',
  stExtra: '',
  stExempt: '',
  stRate: '',
  stCoAllow: '',
  stCoCredit: '',
  stNjTable: '',
  stPct: '',
  stAmt: '',
  localTaxes: [],
  phone: '',
  hireDate: '',
  releaseDate: '',
  workersCompCodeId: '',
  addrLine1: '',
  addrLine2: '',
  addrCity: '',
  addrState: '',
  addrZip: '',
  isActive: true,
};

const EMPTY_ACCRUAL_FORM: AccrualFormState = {
  sickRate: '',
  vacRate: '',
  sickBalance: '',
  vacBalance: '',
  asOf: '',
};

const EMPTY_PAYROLL_FORM: PayrollFormState = {
  employeeId: '',
  payDate: todayISO(),
  periodStart: '',
  periodEnd: '',
  periodsPerYear: '26',
  earnings: [{ kind: 'regular', hours: '', rate: '', amount: '' }],
  taxOverrides: [],
  deductions: [],
};

/** Pay frequency for the single paycheck — the same choices as a pay run. */
const PAY_FREQUENCIES: Array<{ value: string; label: string }> = [
  { value: '52', label: 'Weekly (52)' },
  { value: '26', label: 'Every two weeks (26)' },
  { value: '24', label: 'Twice a month (24)' },
  { value: '12', label: 'Monthly (12)' },
];

const PAY_TYPE_LABELS: Record<string, string> = {
  hourly: 'Hourly',
  salary: 'Salary',
  commission: 'Commission',
};

const EARNING_LABELS: Record<EarningKind, string> = {
  regular: 'Regular',
  overtime: 'Overtime',
  bonus: 'Bonus',
  commission: 'Commission',
  sick: LEAVE_LINE_LABELS.sick,
  vacation: LEAVE_LINE_LABELS.vacation,
};

const ITEM_KIND_LABELS: Record<PayrollItemKind, string> = {
  earning: 'Earning',
  tax: 'Tax',
  deduction: 'Deduction',
  employer_contribution: 'Employer Contribution',
  garnishment: 'Garnishment',
};

const EMPTY_ITEM_FORM: PayrollItemFormState = {
  name: '',
  kind: 'deduction',
  pretax: false,
  taxTracking: 'none',
  expenseAccountId: '',
  liabilityAccountId: '',
  calcBasis: '',
  defaultRate: '',
};

/** GL sides required per payroll item kind (mirrors the service validation). */
const KIND_SIDES: Record<PayrollItemKind, { expense: boolean; liability: boolean }> = {
  earning: { expense: true, liability: false },
  tax: { expense: false, liability: true },
  deduction: { expense: false, liability: true },
  employer_contribution: { expense: true, liability: true },
  garnishment: { expense: false, liability: true },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toDecimalSafe(val: string): Decimal {
  try {
    return new Decimal(val || '0');
  } catch {
    return new Decimal(0);
  }
}

function computeGross(earnings: EarningRow[]): Decimal {
  return earnings.reduce((s, e) => s.plus(toDecimalSafe(e.amount)), new Decimal(0));
}

/** Default tracking type for a new item of a kind (mirrors the service defaults). */
function defaultTrackingFor(kind: PayrollItemKind): string {
  if (kind === 'deduction' || kind === 'garnishment') return 'none';
  if (kind === 'employer_contribution') return 'other';
  if (kind === 'tax') return 'federal_withholding';
  return '';
}

function trackingLabel(t: string | null | undefined): string {
  return t ? TAX_TRACKING_LABELS[t as TaxTracking] ?? t : '';
}

function employeeName(emp: Employee) {
  return `${emp.firstName} ${emp.lastName}`;
}

function employeeToForm(emp: Employee): EmployeeFormState {
  return {
    firstName: emp.firstName,
    lastName: emp.lastName,
    email: emp.email ?? '',
    payType: emp.payType,
    payRate: emp.payRate,
    ssn: '',
    filingStatus:
      emp.w4?.filingStatus === 'married' || emp.w4?.filingStatus === 'head_of_household'
        ? emp.w4.filingStatus
        : 'single',
    w4Version:
      (typeof emp.w4?.formYear === 'number' && emp.w4.formYear < 2020) ||
      (emp.w4?.formYear == null && (emp.w4?.allowances ?? 0) > 0)
        ? '2019'
        : '2020',
    step2: emp.w4?.step2Checkbox ? 'true' : '',
    dependentsAmount: emp.w4?.dependentsAmount != null ? String(emp.w4.dependentsAmount) : '',
    otherIncome: emp.w4?.otherIncome != null ? String(emp.w4.otherIncome) : '',
    w4Deductions: emp.w4?.deductions != null ? String(emp.w4.deductions) : '',
    allowances: emp.w4?.allowances != null ? String(emp.w4.allowances) : '',
    extraWithholding: emp.w4?.extraWithholding != null ? String(emp.w4.extraWithholding) : '',
    exempt: emp.w4?.exempt ? 'true' : '',
    workState: emp.w4?.state ?? '',
    stFiling: emp.w4?.stateW4?.filingStatus ?? '',
    stAllow: emp.w4?.stateW4?.allowances != null ? String(emp.w4.stateW4.allowances) : '',
    stAddl: emp.w4?.stateW4?.additionalAllowances != null ? String(emp.w4.stateW4.additionalAllowances) : '',
    stDeps: emp.w4?.stateW4?.dependents != null ? String(emp.w4.stateW4.dependents) : '',
    stExtra: emp.w4?.stateW4?.extraWithholding != null ? String(emp.w4.stateW4.extraWithholding) : '',
    stExempt: emp.w4?.stateW4?.exempt ? 'true' : '',
    stRate: emp.w4?.stateW4?.rate != null ? String(emp.w4.stateW4.rate) : '',
    stCoAllow: emp.w4?.stateW4?.annualAllowance != null ? String(emp.w4.stateW4.annualAllowance) : '',
    stCoCredit: emp.w4?.stateW4?.taxCreditAllowance != null ? String(emp.w4.stateW4.taxCreditAllowance) : '',
    stNjTable: emp.w4?.stateW4?.njTable ?? '',
    stPct: emp.w4?.stateW4?.fallbackPercent != null ? String(emp.w4.stateW4.fallbackPercent) : '',
    stAmt: emp.w4?.stateW4?.fallbackAmount != null ? String(emp.w4.stateW4.fallbackAmount) : '',
    localTaxes: (emp.w4?.localTaxes ?? []).map((t) => ({
      state: t.state,
      jurisdiction: t.jurisdiction,
      name: t.name,
      resident: t.resident !== false,
      percent: t.percent ?? '',
      amountPerCheck: t.amountPerCheck ?? '',
      allowances: t.allowances != null ? String(t.allowances) : '',
    })),
    phone: emp.phone ?? '',
    hireDate: emp.hireDate ? String(emp.hireDate).slice(0, 10) : '',
    releaseDate: emp.releaseDate ? String(emp.releaseDate).slice(0, 10) : '',
    workersCompCodeId: emp.workersCompCodeId ?? '',
    addrLine1: emp.address?.line1 ?? '',
    addrLine2: emp.address?.line2 ?? '',
    addrCity: emp.address?.city ?? '',
    addrState: emp.address?.state ?? '',
    addrZip: emp.address?.zip ?? '',
    isActive: emp.isActive,
  };
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

/** The employee form's state withholding fields → the stored state W-4 (blank fields dropped). */
function stateW4FromForm(form: EmployeeFormState): StateW4 | null {
  const out: Record<string, unknown> = {};
  const put = (k: keyof StateW4, v: string) => {
    if (v.trim() !== '') out[k] = v.trim();
  };
  put('filingStatus', form.stFiling);
  put('allowances', form.stAllow);
  put('additionalAllowances', form.stAddl);
  put('dependents', form.stDeps);
  put('extraWithholding', form.stExtra);
  put('rate', form.stRate);
  put('annualAllowance', form.stCoAllow);
  put('taxCreditAllowance', form.stCoCredit);
  put('njTable', form.stNjTable);
  put('fallbackPercent', form.stPct);
  put('fallbackAmount', form.stAmt);
  if (form.stExempt === 'true') out.exempt = true;
  return Object.keys(out).length ? (out as StateW4) : null;
}

/**
 * State withholding inputs for the employee's work state (else the address state): the fields that
 * state's formula uses, or — for a state the app doesn't calculate — a percent or amount per check.
 */
function StateTaxFields({
  form,
  onChange,
}: {
  form: EmployeeFormState;
  onChange: (field: keyof EmployeeFormState, value: string) => void;
}) {
  const code = (form.workState.trim() || form.addrState.trim()).toUpperCase();
  const info = stateInfo(code);
  if (!info) {
    return (
      <p className="text-xs text-navy/50 mt-3">
        Choose the state where the employee works (or the state in their address) to set up state income tax
        withholding.
      </p>
    );
  }
  if (info.model === 'none') {
    return <p className="text-xs text-navy/50 mt-3">{info.name} has no state income tax on wages.</p>;
  }
  const fields = STATE_W4_FIELDS[code] ?? [];
  const has = (f: keyof StateW4) => fields.includes(f);
  return (
    <div className="mt-4">
      <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mb-1">
        {info.name} withholding
      </p>
      <p className="text-[11px] text-navy/50 mb-2">{info.rateLabel}.</p>
      <div className="grid grid-cols-2 gap-3">
        {info.model === 'employee' && (
          <>
            <div>
              <Label htmlFor="stPct">Withhold this percent of wages</Label>
              <Input id="stPct" inputMode="decimal" placeholder="e.g. 4.5" value={form.stPct} onChange={(e) => onChange('stPct', e.target.value)} />
            </div>
            <div>
              <Label htmlFor="stAmt">Or this amount per paycheck</Label>
              <Input id="stAmt" inputMode="decimal" placeholder="0.00" value={form.stAmt} onChange={(e) => onChange('stAmt', e.target.value)} />
            </div>
          </>
        )}
        {has('filingStatus') && (
          <div>
            <Label htmlFor="stFiling">State filing status</Label>
            <Select id="stFiling" value={form.stFiling} onChange={(e) => onChange('stFiling', e.target.value)}>
              <option value="">Single</option>
              <option value="married">Married</option>
              <option value="married_separate">Married, withhold at single rate</option>
              <option value="head_of_household">Head of household</option>
            </Select>
          </div>
        )}
        {has('allowances') && (
          <div>
            <Label htmlFor="stAllow">State allowances / exemptions</Label>
            <Input id="stAllow" type="number" min="0" step="1" value={form.stAllow} onChange={(e) => onChange('stAllow', e.target.value)} />
          </div>
        )}
        {has('additionalAllowances') && (
          <div>
            <Label htmlFor="stAddl">Additional allowances</Label>
            <Input id="stAddl" type="number" min="0" step="1" value={form.stAddl} onChange={(e) => onChange('stAddl', e.target.value)} />
          </div>
        )}
        {has('dependents') && (
          <div>
            <Label htmlFor="stDeps">Dependents</Label>
            <Input id="stDeps" type="number" min="0" step="1" value={form.stDeps} onChange={(e) => onChange('stDeps', e.target.value)} />
          </div>
        )}
        {has('rate') && (
          <div>
            <Label htmlFor="stRate">Form A-4 percent</Label>
            <Select id="stRate" value={form.stRate} onChange={(e) => onChange('stRate', e.target.value)}>
              <option value="">2.0% (no A-4 on file)</option>
              {['0', '0.5', '1', '1.5', '2', '2.5', '3', '3.5'].map((r) => (
                <option key={r} value={r}>{r}%</option>
              ))}
            </Select>
          </div>
        )}
        {has('annualAllowance') && (
          <div>
            <Label htmlFor="stCoAllow">DR 0004 annual allowance ($)</Label>
            <Input id="stCoAllow" inputMode="decimal" placeholder="0.00" value={form.stCoAllow} onChange={(e) => onChange('stCoAllow', e.target.value)} />
            <p className="text-[11px] text-navy/50 mt-1">Line 2. Left blank, the amount for the federal W-4 filing status is used.</p>
          </div>
        )}
        {has('taxCreditAllowance') && (
          <div>
            <Label htmlFor="stCoCredit">DR 0004 Line 3 tax credit allowance ($)</Label>
            <Input id="stCoCredit" inputMode="decimal" placeholder="0.00" value={form.stCoCredit} onChange={(e) => onChange('stCoCredit', e.target.value)} />
            <p className="text-[11px] text-navy/50 mt-1">A yearly amount, on the DR 0004 from 2027.</p>
          </div>
        )}
        {has('njTable') && (
          <div>
            <Label htmlFor="stNjTable">NJ-W4 rate table</Label>
            <Select id="stNjTable" value={form.stNjTable} onChange={(e) => onChange('stNjTable', e.target.value)}>
              <option value="">From filing status</option>
              <option value="A">Table A</option>
              <option value="B">Table B</option>
            </Select>
          </div>
        )}
        <div>
          <Label htmlFor="stExtra">Extra state withholding per paycheck</Label>
          <Input id="stExtra" inputMode="decimal" placeholder="0.00" value={form.stExtra} onChange={(e) => onChange('stExtra', e.target.value)} />
        </div>
      </div>
      <label className="flex items-start gap-2 text-sm text-navy mt-3">
        <input
          type="checkbox"
          className="mt-1"
          checked={form.stExempt === 'true'}
          onChange={(e) => onChange('stExempt', e.target.checked ? 'true' : '')}
        />
        <span>Exempt from {info.name} income tax withholding</span>
      </label>
      {info.localNote && <p className="text-[11px] text-navy/50 mt-2">{info.localNote}</p>}
    </div>
  );
}

/** The employee form's local tax rows → the stored list (rows with no place chosen dropped). */
function localTaxesFromForm(rows: LocalTaxRow[]): LocalTaxSetup[] {
  return rows
    .filter((r) => r.jurisdiction)
    .map((r) => {
      const place = localJurisdiction(r.jurisdiction);
      return {
        state: place?.state ?? r.state,
        jurisdiction: r.jurisdiction,
        name: place?.name ?? r.name.trim(),
        resident: r.resident,
        ...(r.percent.trim() ? { percent: r.percent.trim() } : {}),
        ...(r.amountPerCheck.trim() ? { amountPerCheck: r.amountPerCheck.trim() } : {}),
        ...(place?.method === 'nyc' && r.allowances.trim() ? { allowances: Number(r.allowances) } : {}),
      };
    });
}

/**
 * City / county income taxes for the employee: a picker of the places the app knows in the work
 * state (with their rates built in), or "Other" to type a place and its rate. Several can apply
 * to one person — the city they work in and the one they live in, say.
 */
function LocalTaxFields({
  form,
  onLocalTaxes,
}: {
  form: EmployeeFormState;
  onLocalTaxes: (rows: LocalTaxRow[]) => void;
}) {
  const code = (form.workState.trim() || form.addrState.trim()).toUpperCase();
  const info = stateInfo(code);
  const places = localJurisdictionsFor(code);
  const rows = form.localTaxes;
  const set = (i: number, patch: Partial<LocalTaxRow>) => onLocalTaxes(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const add = () =>
    onLocalTaxes([...rows, { state: code, jurisdiction: '', name: '', resident: true, percent: '', amountPerCheck: '', allowances: '' }]);

  return (
    <div className="mt-4">
      <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mb-1">City / county income tax</p>
      {rows.length === 0 && (
        <p className="text-[11px] text-navy/50 mb-2">
          {!info
            ? 'Choose the state first. If the employee also owes a city or county income tax, add it here.'
            : places.length > 0
              ? `Some places in ${info.name} tax wages. If the employee lives or works in one, add it and the tax is withheld from each paycheck.`
              : `The app knows of no city or county income tax withheld from pay in ${info.name}. If one applies, add it and enter its rate.`}
        </p>
      )}
      <div className="flex flex-col gap-3">
        {rows.map((row, i) => {
          const place = localJurisdiction(row.jurisdiction);
          const rowState = place?.state ?? (row.state || code);
          // The places of the row's own state (it stays put if the work state is changed later).
          const options = rowState === code ? places : localJurisdictionsFor(rowState);
          const isOther = row.jurisdiction === OTHER_LOCAL;
          const needsOwnFigure = isOther || (!!place && place.method !== 'nyc' && place.rates.length === 0);
          const preview: LocalTaxSetup | null = row.jurisdiction
            ? {
                state: rowState,
                jurisdiction: row.jurisdiction,
                name: place?.name ?? row.name,
                resident: row.resident,
                ...(row.percent.trim() ? { percent: row.percent.trim() } : {}),
                ...(row.amountPerCheck.trim() ? { amountPerCheck: row.amountPerCheck.trim() } : {}),
              }
            : null;
          let how = '';
          try {
            how = preview ? describeLocalTax(preview) : '';
          } catch {
            how = ''; // a half-typed percent
          }
          return (
            <div key={i} className="rounded-lg border border-slate-200 p-3" data-local-tax-row="">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label htmlFor={`locPlace${i}`}>City or county{rowState ? ` (${rowState})` : ''}</Label>
                  <Select
                    id={`locPlace${i}`}
                    value={row.jurisdiction}
                    onChange={(e) => set(i, { jurisdiction: e.target.value, state: rowState, percent: '', amountPerCheck: '', allowances: '' })}
                  >
                    <option value="">Choose…</option>
                    {options.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                    <option value={OTHER_LOCAL}>Other (not listed)…</option>
                  </Select>
                </div>
                <div>
                  <Label htmlFor={`locRes${i}`}>The employee</Label>
                  <Select
                    id={`locRes${i}`}
                    value={row.resident ? 'resident' : 'nonresident'}
                    onChange={(e) => set(i, { resident: e.target.value === 'resident' })}
                  >
                    <option value="resident">Lives there</option>
                    <option value="nonresident">Works there, lives elsewhere</option>
                  </Select>
                </div>
                {isOther && (
                  <div className="col-span-2">
                    <Label htmlFor={`locName${i}`}>Name of the city, county or district *</Label>
                    <Input id={`locName${i}`} maxLength={60} value={row.name} onChange={(e) => set(i, { name: e.target.value })} />
                  </div>
                )}
                {row.jurisdiction && (
                  <>
                    <div>
                      <Label htmlFor={`locPct${i}`}>{needsOwnFigure ? 'Percent of wages' : 'Use this percent instead'}</Label>
                      <Input
                        id={`locPct${i}`}
                        inputMode="decimal"
                        placeholder={needsOwnFigure ? 'e.g. 1.5' : 'Built-in rate'}
                        value={row.percent}
                        onChange={(e) => set(i, { percent: e.target.value })}
                      />
                    </div>
                    <div>
                      <Label htmlFor={`locAmt${i}`}>Or an amount per paycheck</Label>
                      <Input
                        id={`locAmt${i}`}
                        inputMode="decimal"
                        placeholder="0.00"
                        value={row.amountPerCheck}
                        onChange={(e) => set(i, { amountPerCheck: e.target.value })}
                      />
                    </div>
                  </>
                )}
                {place?.method === 'nyc' && (
                  <div>
                    <Label htmlFor={`locAllow${i}`}>New York City allowances (IT-2104)</Label>
                    <Input id={`locAllow${i}`} type="number" min="0" step="1" value={row.allowances} onChange={(e) => set(i, { allowances: e.target.value })} />
                  </div>
                )}
              </div>
              <div className="mt-2 flex items-start justify-between gap-3">
                <p className="text-[11px] text-navy/60">
                  {how && !/[.:]$/.test(how) ? `${how}.` : how}
                  {place?.note ? ` ${place.note}` : ''}
                </p>
                <button type="button" className="shrink-0 text-xs text-electric hover:underline" onClick={() => onLocalTaxes(rows.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {rows.length < MAX_LOCAL_TAXES && (
        <button type="button" className="mt-2 text-xs text-electric hover:underline" onClick={add}>
          {rows.length === 0 ? '+ Add a city or county tax' : '+ Add another'}
        </button>
      )}
    </div>
  );
}

const STATE_OPTIONS = [...STATES].sort((a, b) => a.name.localeCompare(b.name));

/** A two-letter state picker (all states and DC, by name). */
function StateSelect({
  id,
  value,
  onChange,
  blankLabel,
  'aria-label': ariaLabel,
}: {
  id?: string;
  value: string;
  onChange: (code: string) => void;
  blankLabel: string;
  'aria-label'?: string;
}) {
  const code = value.trim().toUpperCase();
  return (
    <Select id={id} aria-label={ariaLabel} value={code} onChange={(e) => onChange(e.target.value)}>
      <option value="">{blankLabel}</option>
      {/* A code typed in an earlier version that is not a state stays visible until changed. */}
      {code && !stateInfo(code) && <option value={code}>{code}</option>}
      {STATE_OPTIONS.map((s) => (
        <option key={s.code} value={s.code}>
          {s.name}
        </option>
      ))}
    </Select>
  );
}

function EmployeeForm({
  form,
  onChange,
  onLocalTaxes,
  ssnLast4,
  showPayrollInfo,
  wcCodes = [],
}: {
  form: EmployeeFormState;
  onChange: (field: keyof EmployeeFormState, value: string) => void;
  onLocalTaxes: (rows: LocalTaxRow[]) => void;
  ssnLast4?: string | null;
  showPayrollInfo?: boolean;
  wcCodes?: WcCode[];
}) {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="firstName">First Name *</Label>
          <Input
            id="firstName"
            placeholder="Jane"
            autoFocus
            value={form.firstName}
            onChange={(e) => onChange('firstName', e.target.value)}
            required
          />
        </div>
        <div>
          <Label htmlFor="lastName">Last Name *</Label>
          <Input
            id="lastName"
            placeholder="Doe"
            value={form.lastName}
            onChange={(e) => onChange('lastName', e.target.value)}
            required
          />
        </div>
      </div>
      <div>
        <Label htmlFor="empEmail">Email</Label>
        <Input
          id="empEmail"
          type="email"
          placeholder="jane@example.com"
          value={form.email}
          onChange={(e) => onChange('email', e.target.value)}
        />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="payType">Pay Type *</Label>
          <Select
            id="payType"
            value={form.payType}
            onChange={(e) => onChange('payType', e.target.value)}
          >
            <option value="salary">Salary</option>
            <option value="hourly">Hourly</option>
            <option value="commission">Commission</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="payRate">Pay Rate *</Label>
          <Input
            id="payRate"
            type="number"
            min="0"
            step="0.01"
            placeholder="0.00"
            value={form.payRate}
            onChange={(e) => onChange('payRate', e.target.value)}
          />
        </div>
      </div>

      {showPayrollInfo && (
        <>
          <div className="border-t border-slate-200 pt-3">
            <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mb-3">
              Payroll Info
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="empSsn">SSN</Label>
                <Input
                  id="empSsn"
                  placeholder={ssnLast4 ? `•••-••-${ssnLast4} (on file)` : '123-45-6789'}
                  value={form.ssn}
                  onChange={(e) => onChange('ssn', e.target.value)}
                  autoComplete="off"
                />
                {ssnLast4 && (
                  <p className="text-[11px] text-navy/40 mt-1">
                    Leave blank to keep the SSN on file.
                  </p>
                )}
              </div>
              <div>
                <Label htmlFor="empPhone">Phone</Label>
                <Input
                  id="empPhone"
                  value={form.phone}
                  onChange={(e) => onChange('phone', e.target.value)}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 mt-3">
              <div>
                <Label htmlFor="empHire">Hire date</Label>
                <Input id="empHire" type="date" value={form.hireDate} onChange={(e) => onChange('hireDate', e.target.value)} />
              </div>
              <div>
                <Label htmlFor="empRelease">Release date</Label>
                <Input id="empRelease" type="date" value={form.releaseDate} onChange={(e) => onChange('releaseDate', e.target.value)} />
              </div>
            </div>

            <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mt-4 mb-2">
              Federal W-4
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="empW4Version">Form version</Label>
                <Select id="empW4Version" value={form.w4Version} onChange={(e) => onChange('w4Version', e.target.value)}>
                  <option value="2020">2020 or later</option>
                  <option value="2019">2019 or earlier (allowances)</option>
                </Select>
              </div>
              <div>
                <Label htmlFor="empFiling">Filing status</Label>
                <Select id="empFiling" value={form.filingStatus} onChange={(e) => onChange('filingStatus', e.target.value)}>
                  <option value="single">Single or married filing separately</option>
                  <option value="married">Married filing jointly</option>
                  {form.w4Version === '2020' && <option value="head_of_household">Head of household</option>}
                </Select>
              </div>
            </div>
            {form.w4Version === '2020' ? (
              <>
                <label className="flex items-start gap-2 text-sm text-navy mt-3">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={form.step2 === 'true'}
                    onChange={(e) => onChange('step2', e.target.checked ? 'true' : '')}
                  />
                  <span>Step 2: multiple jobs or spouse works (box checked)</span>
                </label>
                <div className="grid grid-cols-2 gap-3 mt-3">
                  <div>
                    <Label htmlFor="empDepAmt">Step 3: dependents amount ($ per year)</Label>
                    <Input id="empDepAmt" inputMode="decimal" placeholder="0.00" value={form.dependentsAmount} onChange={(e) => onChange('dependentsAmount', e.target.value)} />
                  </div>
                  <div>
                    <Label htmlFor="empOther">Step 4(a): other income ($ per year)</Label>
                    <Input id="empOther" inputMode="decimal" placeholder="0.00" value={form.otherIncome} onChange={(e) => onChange('otherIncome', e.target.value)} />
                  </div>
                  <div>
                    <Label htmlFor="empDed">Step 4(b): deductions ($ per year)</Label>
                    <Input id="empDed" inputMode="decimal" placeholder="0.00" value={form.w4Deductions} onChange={(e) => onChange('w4Deductions', e.target.value)} />
                  </div>
                  <div>
                    <Label htmlFor="empExtraWh">Step 4(c): extra withholding per paycheck</Label>
                    <Input id="empExtraWh" inputMode="decimal" placeholder="0.00" value={form.extraWithholding} onChange={(e) => onChange('extraWithholding', e.target.value)} />
                  </div>
                </div>
              </>
            ) : (
              <div className="grid grid-cols-2 gap-3 mt-3">
                <div>
                  <Label htmlFor="empAllow">Allowances</Label>
                  <Input id="empAllow" type="number" min="0" step="1" value={form.allowances} onChange={(e) => onChange('allowances', e.target.value)} />
                </div>
                <div>
                  <Label htmlFor="empExtraWh">Extra withholding per paycheck</Label>
                  <Input id="empExtraWh" inputMode="decimal" placeholder="0.00" value={form.extraWithholding} onChange={(e) => onChange('extraWithholding', e.target.value)} />
                </div>
              </div>
            )}
            <label className="flex items-start gap-2 text-sm text-navy mt-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={form.exempt === 'true'}
                onChange={(e) => onChange('exempt', e.target.checked ? 'true' : '')}
              />
              <span>Exempt from federal income tax withholding (Social Security and Medicare still apply)</span>
            </label>
            <div className="grid grid-cols-2 gap-3 mt-3">
              <div>
                <Label htmlFor="empWorkState">State where the employee works</Label>
                <StateSelect
                  id="empWorkState"
                  value={form.workState}
                  onChange={(code) => onChange('workState', code)}
                  blankLabel="Same as the address below"
                />
              </div>
              <div>
                <Label htmlFor="empWc">Workers&apos; comp class</Label>
                <Select id="empWc" value={form.workersCompCodeId} onChange={(e) => onChange('workersCompCodeId', e.target.value)}>
                  <option value="">None</option>
                  {wcCodes
                    .filter((c) => c.isActive || c.id === form.workersCompCodeId)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.code}
                        {c.description ? ` — ${c.description}` : ''}
                      </option>
                    ))}
                </Select>
              </div>
            </div>
            <StateTaxFields form={form} onChange={onChange} />
            <LocalTaxFields form={form} onLocalTaxes={onLocalTaxes} />
          </div>

          <div className="border-t border-slate-200 pt-3">
            <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mb-3">
              Address
            </p>
            <div className="flex flex-col gap-3">
              <Input
                placeholder="Street address"
                value={form.addrLine1}
                onChange={(e) => onChange('addrLine1', e.target.value)}
              />
              <Input
                placeholder="Apt / Suite (optional)"
                value={form.addrLine2}
                onChange={(e) => onChange('addrLine2', e.target.value)}
              />
              <div className="grid grid-cols-3 gap-3">
                <Input
                  placeholder="City"
                  value={form.addrCity}
                  onChange={(e) => onChange('addrCity', e.target.value)}
                />
                <StateSelect
                  aria-label="State"
                  value={form.addrState}
                  onChange={(code) => onChange('addrState', code)}
                  blankLabel="State"
                />
                <Input
                  placeholder="ZIP"
                  value={form.addrZip}
                  onChange={(e) => onChange('addrZip', e.target.value)}
                />
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Calculated taxes for the Run Payroll form. Every amount comes from the server (the same
 * engine as pay runs). A calculated tax can be changed only through the matching TAX payroll
 * item, so the W-2 and 941 always know which box it belongs in; other tax items (for example
 * state withholding) can be added the same way.
 */
const OVERRIDABLE_TRACKING: string[] = [
  ...trackingChoicesFor('tax'),
  'employer_social_security',
  'employer_medicare',
  'futa',
  'sui',
  'workers_comp',
];

function TaxPreviewSection({
  preview,
  previewing,
  error,
  overrides,
  payrollItems,
  taxItemForTracking,
  onOverride,
}: {
  preview: PaycheckPreview | null;
  previewing: boolean;
  error: string | null;
  overrides: TaxOverrideRow[];
  payrollItems: PayrollItem[];
  taxItemForTracking: (tracking: string | null, kind: string) => PayrollItem | undefined;
  onOverride: (payrollItemId: string, amount: string | null) => void;
}) {
  const overrideFor = (itemId: string | undefined) =>
    itemId ? overrides.find((o) => o.payrollItemId === itemId) : undefined;
  const taxLines = preview?.lines.filter((l) => l.kind === 'tax') ?? [];
  const employerLines = preview?.lines.filter((l) => l.kind === 'employer_contribution') ?? [];
  const shownTracking = new Set([...taxLines, ...employerLines].map((l) => l.taxTracking));
  // Overrides set to 0 drop the line from the preview: keep them visible so they can be undone.
  const hidden = overrides.filter((o) => {
    const item = payrollItems.find((i) => i.id === o.payrollItemId);
    return item && !shownTracking.has(item.taxTracking);
  });
  const addable = payrollItems.filter(
    (i) =>
      i.isActive &&
      (i.kind === 'tax' || i.kind === 'employer_contribution') &&
      !!i.taxTracking &&
      OVERRIDABLE_TRACKING.includes(i.taxTracking) &&
      !shownTracking.has(i.taxTracking) &&
      !overrides.some((o) => o.payrollItemId === i.id),
  );

  const row = (l: PaycheckPreview['lines'][number], idx: number) => {
    const item = taxItemForTracking(l.taxTracking, l.kind);
    const ov = overrideFor(item?.id);
    return (
      <div key={`${l.kind}-${idx}`} className="flex items-center gap-2 mb-1.5">
        <span className="flex-1 text-sm text-navy/80">
          {l.name}
          {ov && <Badge tone="warning" className="ml-2">changed</Badge>}
        </span>
        {item ? (
          <Input
            type="number"
            min="0"
            step="0.01"
            value={ov ? ov.amount : l.amount}
            onChange={(e) => onOverride(item.id, e.target.value)}
            className="w-28 text-right"
            title={`Change the calculated amount (tax item: ${item.name})`}
          />
        ) : (
          <span
            className="w-28 text-right font-mono text-sm"
            title="There is no active tax item of this type, so this amount can't be changed here"
          >
            {formatCurrency(l.amount)}
          </span>
        )}
        {ov && item ? (
          <button
            type="button"
            onClick={() => onOverride(item.id, null)}
            className="text-xs text-electric hover:underline w-14"
          >
            Reset
          </button>
        ) : (
          <span className="w-14" />
        )}
      </div>
    );
  };

  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <div className="flex items-center justify-between mb-2">
        <Label>Taxes (calculated)</Label>
        {previewing && <Spinner className="h-4 w-4 text-electric" />}
      </div>
      {error ? (
        <p className="text-xs text-red-500 font-medium">{error}</p>
      ) : !preview ? (
        <p className="text-xs text-navy/40 italic">Enter earnings to calculate taxes.</p>
      ) : (
        <>
          <p className="text-[11px] font-semibold uppercase tracking-wide text-navy/40 mb-1">
            Withheld from the employee
          </p>
          {taxLines.length === 0 && (
            <p className="text-xs text-navy/40 italic mb-1">No withholding on this check.</p>
          )}
          {taxLines.map(row)}
          <p className="text-[11px] font-semibold uppercase tracking-wide text-navy/40 mt-2 mb-1">
            Paid by the company
          </p>
          {employerLines.length === 0 && (
            <p className="text-xs text-navy/40 italic mb-1">No employer taxes on this check.</p>
          )}
          {employerLines.map(row)}
          {hidden.map((o) => {
            const item = payrollItems.find((i) => i.id === o.payrollItemId)!;
            return (
              <div key={o.payrollItemId} className="flex items-center gap-2 mb-1.5">
                <span className="flex-1 text-sm text-navy/80">
                  {item.name} <Badge tone="warning" className="ml-2">changed</Badge>
                </span>
                <Input
                  type="number"
                  min="0"
                  step="0.01"
                  value={o.amount}
                  onChange={(e) => onOverride(item.id, e.target.value)}
                  className="w-28 text-right"
                />
                <button
                  type="button"
                  onClick={() => onOverride(item.id, null)}
                  className="text-xs text-electric hover:underline w-14"
                >
                  Remove
                </button>
              </div>
            );
          })}
          {addable.length > 0 && (
            <div className="mt-2">
              <Select
                value=""
                onChange={(e) => e.target.value && onOverride(e.target.value, '0.00')}
                className="w-64"
                title="Add a tax the calculation doesn't include (for example state withholding)"
              >
                <option value="">+ Add a tax item…</option>
                {addable.map((i) => (
                  <option key={i.id} value={i.id}>{i.name}</option>
                ))}
              </Select>
            </div>
          )}
          <p className="text-[11px] text-navy/40 mt-2">
            Federal taxable wages {formatCurrency(preview.wages.incomeTaxWages)} · Social Security
            and Medicare wages {formatCurrency(preview.wages.ficaWages)}
          </p>
          {(preview.notes ?? []).map((n) => (
            <p key={n} className="text-[11px] text-amber-700 mt-1">{n}</p>
          ))}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function EmployeesPage() {
  // useFocusParam reads the URL (useSearchParams), which needs a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <EmployeesPageContent />
    </Suspense>
  );
}

function EmployeesPageContent() {
  // Preferences > Payroll & Employees: the company pay period is the paycheck's default frequency
  // (the same default a pay run uses), not always "every two weeks".
  const prefs = usePreferences();
  const defaultPeriodsPerYear = String(PAY_PERIODS_PER_YEAR[prefs.company.payrollPayPeriod] ?? 26);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [paychecks, setPaychecks] = useState<Paycheck[]>([]);
  const [payrollItems, setPayrollItems] = useState<PayrollItem[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const hasLoadedRef = useRef(false);
  const [showInactive, setShowInactive] = useState(false);

  // Payroll item modal (add + edit share the form)
  const [itemOpen, setItemOpen] = useState(false);
  const [itemEditId, setItemEditId] = useState<string | null>(null);
  const [itemForm, setItemForm] = useState<PayrollItemFormState>(EMPTY_ITEM_FORM);
  const [itemSaving, setItemSaving] = useState(false);

  // Add employee modal
  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState<EmployeeFormState>(EMPTY_EMPLOYEE_FORM);
  const [addSaving, setAddSaving] = useState(false);

  // Edit employee modal
  const [editOpen, setEditOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<EmployeeFormState>(EMPTY_EMPLOYEE_FORM);
  const [editSaving, setEditSaving] = useState(false);

  // Leave accruals (within the edit modal)
  const [accrualForm, setAccrualForm] = useState<AccrualFormState>(EMPTY_ACCRUAL_FORM);
  const [accrualRow, setAccrualRow] = useState<AccrualRow | null>(null);
  const [accrualSaving, setAccrualSaving] = useState(false);

  // Run payroll modal
  const [payrollOpen, setPayrollOpen] = useState(false);
  const [payrollForm, setPayrollForm] = useState<PayrollFormState>(EMPTY_PAYROLL_FORM);
  const [payrollSaving, setPayrollSaving] = useState(false);
  // Print later: kept out of payrollForm, so ticking it does not recalculate the check (the
  // preview never uses it); sent with the post only.
  const [payrollToPrint, setPayrollToPrint] = useState(false);
  // Server-side calculation of the check (same engine as pay runs).
  const [payrollPreview, setPayrollPreview] = useState<PaycheckPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  // The paid employee's sick / vacation balances, shown beside Sick Pay and Vacation Pay lines.
  const [payrollLeave, setPayrollLeave] = useState<AccrualRow | null>(null);

  // Voiding state (paycheck pending confirmation + id being voided)
  const [pendingVoid, setPendingVoid] = useState<(Paycheck & { employeeName: string }) | null>(null);
  const [voidingId, setVoidingId] = useState<string | null>(null);
  // In-app notice dialog (duplicate pay date warning / payroll liabilities notice)
  const [notice, setNotice] = useState<{ title: string; body: string } | null>(null);
  // Edit paycheck (void + repost on the server)
  const [editPaycheck, setEditPaycheck] = useState<{ id: string; employeeName: string } | null>(null);
  const [wcCodes, setWcCodes] = useState<WcCode[]>([]);

  // Deactivation confirm state
  const [pendingDeactivate, setPendingDeactivate] = useState<Employee | null>(null);
  const [deactivating, setDeactivating] = useState(false);

  // Portal password modal state
  const [portalTarget, setPortalTarget] = useState<Employee | null>(null);
  const [portalPassword, setPortalPassword] = useState('');
  const [portalSaving, setPortalSaving] = useState(false);
  // Where employees sign in to the portal (lib/portalAddress.ts), worked out when the window opens.
  const [portalAddrs, setPortalAddrs] = useState<PortalAddresses | null>(null);

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------

  async function fetchAll() {
    setLoading(true);
    try {
      const [empData, pcData, itemData, acctData] = await Promise.all([
        api.get<Employee[]>('/api/employees?includeInactive=true'),
        api.get<Paycheck[]>('/api/payroll?includeVoided=true'),
        api.get<PayrollItem[]>('/api/payroll-items?includeInactive=true'),
        api.get<Account[]>('/api/accounts'),
      ]);
      setEmployees(empData);
      setPaychecks(pcData);
      setPayrollItems(itemData);
      setAccounts(acctData);
      setLoadError(null);
      hasLoadedRef.current = true;
      // Workers' comp codes are optional — the page works without them.
      api.get<WcCode[]>('/api/payroll/workers-comp').then(setWcCodes).catch(() => setWcCodes([]));
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to load data';
      if (!hasLoadedRef.current) setLoadError(msg);
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------------------------------------------------------------------------
  // Add employee
  // ---------------------------------------------------------------------------

  function openAddModal() {
    setAddForm(EMPTY_EMPLOYEE_FORM);
    setAddOpen(true);
  }

  function updateAddForm(field: keyof EmployeeFormState, value: string) {
    setAddForm((prev) => ({ ...prev, [field]: value }));
  }

  async function handleAdd() {
    if (!addForm.firstName.trim()) { toast('First name is required', 'danger'); return; }
    if (!addForm.lastName.trim()) { toast('Last name is required', 'danger'); return; }
    if (!addForm.payRate || Number(addForm.payRate) < 0) {
      toast('Pay rate must be 0 or more', 'danger'); return;
    }
    setAddSaving(true);
    let created: Employee | null = null;
    try {
      created = await api.post<Employee>('/api/employees', {
        firstName: addForm.firstName.trim(),
        lastName: addForm.lastName.trim(),
        email: addForm.email.trim() || undefined,
        payType: addForm.payType,
        payRate: addForm.payRate,
      });
      // The W-4, state and local tax setup, SSN and address are saved onto the new employee.
      await api.patch(`/api/employees/${created.id}`, buildPatchBody(addForm));
      toast('Employee created', 'success');
      setAddOpen(false);
      await fetchAll();
    } catch (err) {
      if (created) {
        // The employee exists but the tax details were refused: carry on in the edit form, with
        // what was typed, so nothing is lost and a second "Create" can't add a duplicate.
        toast(
          `${created.firstName} ${created.lastName} was added, but the payroll details were not saved: ${err instanceof ApiError ? err.message : 'something went wrong'}`,
          'danger',
        );
        setAddOpen(false);
        await fetchAll();
        setEditId(created.id);
        setEditForm({ ...addForm });
        setAccrualRow(null);
        setAccrualForm(EMPTY_ACCRUAL_FORM);
        setEditOpen(true);
      } else {
        toast(err instanceof ApiError ? err.message : 'Failed to create employee', 'danger');
      }
    } finally {
      setAddSaving(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Edit employee
  // ---------------------------------------------------------------------------

  function openEditModal(emp: Employee) {
    setEditId(emp.id);
    setEditForm(employeeToForm(emp));
    setAccrualRow(null);
    setAccrualForm(EMPTY_ACCRUAL_FORM);
    setEditOpen(true);
    // Load the leave-accrual policy + derived balances (best-effort).
    api
      .get<AccrualRow[]>(`/api/payroll/accruals?employeeId=${encodeURIComponent(emp.id)}`)
      .then(([row]) => {
        if (!row) return;
        setAccrualRow(row);
        if (row.hasPolicy) {
          setAccrualForm({
            sickRate: row.sick.rate ?? '',
            vacRate: row.vacation.rate ?? '',
            sickBalance: row.sick.starting,
            vacBalance: row.vacation.starting,
            asOf: row.asOf ?? '',
          });
        }
      })
      .catch(() => {
        /* accruals are optional — the rest of the modal still works */
      });
  }

  // Search (Ctrl+K) links an employee as /employees?focus=<id>: open them in Edit Employee, as the
  // Customer and Vendor lists open theirs. Search finds inactive employees too, so show those rows
  // as well rather than leave the one being edited missing from the list behind the window.
  useFocusParam(employees, loading, (emp) => {
    if (!emp.isActive) setShowInactive(true);
    openEditModal(emp);
  });

  function updateAccrualForm(field: keyof AccrualFormState, value: string) {
    setAccrualForm((prev) => ({ ...prev, [field]: value }));
  }

  async function handleSaveAccruals() {
    if (!editId) return;
    const hasAny = [
      accrualForm.sickRate, accrualForm.vacRate,
      accrualForm.sickBalance, accrualForm.vacBalance,
    ].some((v) => v.trim() !== '');
    setAccrualSaving(true);
    try {
      const row = await api.put<AccrualRow>('/api/payroll/accruals', {
        employeeId: editId,
        // Empty form clears the policy (PUT with policy: null).
        policy: hasAny
          ? {
              sickRateHrsPerHour: accrualForm.sickRate ? Number(accrualForm.sickRate) : null,
              vacRateHrsPerHour: accrualForm.vacRate ? Number(accrualForm.vacRate) : null,
              sickBalance: accrualForm.sickBalance ? Number(accrualForm.sickBalance) : null,
              vacBalance: accrualForm.vacBalance ? Number(accrualForm.vacBalance) : null,
              asOf: accrualForm.asOf || null,
            }
          : null,
      });
      setAccrualRow(row);
      toast(hasAny ? 'Leave accruals saved' : 'Leave accrual policy cleared', 'success');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to save leave accruals', 'danger');
    } finally {
      setAccrualSaving(false);
    }
  }

  function updateEditForm(field: keyof EmployeeFormState, value: string) {
    setEditForm((prev) => ({ ...prev, [field]: value }));
  }

  function buildPatchBody(form: EmployeeFormState) {
    const localTaxes = localTaxesFromForm(form.localTaxes);
    const hasAddress =
      form.addrLine1.trim() || form.addrLine2.trim() || form.addrCity.trim() ||
      form.addrState.trim() || form.addrZip.trim();
    return {
      firstName: form.firstName.trim(),
      lastName: form.lastName.trim(),
      email: form.email.trim() || null,
      payType: form.payType,
      payRate: form.payRate,
      // SSN only when a new value was typed — blank keeps what is on file.
      ...(form.ssn.trim() ? { ssn: form.ssn.trim() } : {}),
      w4:
        form.w4Version === '2019'
          ? {
              formYear: 2019,
              filingStatus: form.filingStatus === 'married' ? 'married' : 'single',
              allowances: form.allowances ? Number(form.allowances) : 0,
              extraWithholding: form.extraWithholding || '0',
              exempt: form.exempt === 'true',
              ...(form.workState.trim() ? { state: form.workState.trim().toUpperCase() } : {}),
              stateW4: stateW4FromForm(form),
              ...(localTaxes.length ? { localTaxes } : {}),
            }
          : {
              formYear: 2020,
              filingStatus: form.filingStatus,
              step2Checkbox: form.step2 === 'true',
              dependentsAmount: form.dependentsAmount || '0',
              otherIncome: form.otherIncome || '0',
              deductions: form.w4Deductions || '0',
              extraWithholding: form.extraWithholding || '0',
              exempt: form.exempt === 'true',
              ...(form.workState.trim() ? { state: form.workState.trim().toUpperCase() } : {}),
              stateW4: stateW4FromForm(form),
              ...(localTaxes.length ? { localTaxes } : {}),
            },
      phone: form.phone.trim() || null,
      hireDate: form.hireDate || null,
      releaseDate: form.releaseDate || null,
      workersCompCodeId: form.workersCompCodeId || null,
      address: hasAddress
        ? {
            line1: form.addrLine1.trim(),
            line2: form.addrLine2.trim() || undefined,
            city: form.addrCity.trim(),
            state: form.addrState.trim(),
            zip: form.addrZip.trim(),
          }
        : null,
    };
  }

  async function handleEditSave() {
    if (!editId) return;
    if (!editForm.firstName.trim()) { toast('First name is required', 'danger'); return; }
    if (!editForm.lastName.trim()) { toast('Last name is required', 'danger'); return; }
    if (!editForm.payRate || Number(editForm.payRate) < 0) {
      toast('Pay rate must be 0 or more', 'danger'); return;
    }
    setEditSaving(true);
    try {
      await api.patch(`/api/employees/${editId}`, buildPatchBody(editForm));
      toast('Employee updated', 'success');
      setEditOpen(false);
      await fetchAll();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to update employee', 'danger');
    } finally {
      setEditSaving(false);
    }
  }

  async function setActive(emp: Employee, isActive: boolean) {
    const verb = isActive ? 'reactivate' : 'deactivate';
    try {
      await api.patch(`/api/employees/${emp.id}`, { isActive });
      toast(`Employee ${verb}d`, 'success');
      await fetchAll();
      return true;
    } catch (err) {
      toast(err instanceof ApiError ? err.message : `Failed to ${verb} employee`, 'danger');
      return false;
    }
  }

  function handleToggleActive(emp: Employee) {
    if (emp.isActive) {
      setPendingDeactivate(emp);
    } else {
      void setActive(emp, true);
    }
  }

  async function handleConfirmDeactivate() {
    if (!pendingDeactivate) return;
    setDeactivating(true);
    const ok = await setActive(pendingDeactivate, false);
    setDeactivating(false);
    if (ok) setPendingDeactivate(null);
  }

  // ---------------------------------------------------------------------------
  // Portal password
  // ---------------------------------------------------------------------------

  function openPortalModal(emp: Employee) {
    setPortalPassword('');
    setPortalTarget(emp);
    setPortalAddrs(null);
    currentPortalAddresses()
      .then(setPortalAddrs)
      .catch(() => setPortalAddrs(null));
  }

  async function copyPortalAddress(address: string) {
    try {
      await navigator.clipboard.writeText(address);
      toast('Portal address copied', 'success');
    } catch {
      toast('Could not copy. Select the address and copy it by hand.', 'danger');
    }
  }

  async function handleSetPortalPassword() {
    if (!portalTarget) return;
    if (portalPassword.length < MIN_PASSWORD_LENGTH) {
      toast(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`, 'danger');
      return;
    }
    setPortalSaving(true);
    try {
      await api.post(`/api/employees/${portalTarget.id}/portal-password`, {
        password: portalPassword,
      });
      toast('Portal access enabled', 'success');
      setPortalTarget(null);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to set password', 'danger');
    } finally {
      setPortalSaving(false);
    }
  }

  /** Remove the employee's portal access (also signs out any portal session). */
  async function handleRemovePortalAccess() {
    if (!portalTarget) return;
    setPortalSaving(true);
    try {
      await api.del(`/api/employees/${portalTarget.id}/portal-password`);
      toast('Portal access removed', 'success');
      setPortalTarget(null);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to remove access', 'danger');
    } finally {
      setPortalSaving(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Run payroll
  // ---------------------------------------------------------------------------

  function defaultEarningsFor(emp: Employee | undefined): EarningRow[] {
    return [
      {
        kind: 'regular',
        hours: '',
        rate: emp?.payType === 'hourly' ? emp.payRate : '',
        amount: '',
      },
    ];
  }

  function openPayrollModal(empId?: string) {
    const activeEmployees = employees.filter((e) => e.isActive);
    const target =
      activeEmployees.find((e) => e.id === empId) ?? activeEmployees[0];
    setPayrollForm({
      ...EMPTY_PAYROLL_FORM,
      employeeId: target?.id ?? '',
      payDate: todayISO(),
      periodsPerYear: defaultPeriodsPerYear,
      earnings: defaultEarningsFor(target),
    });
    setPayrollToPrint(false);
    setPayrollOpen(true);
  }

  function updatePayrollField(
    field: keyof Omit<PayrollFormState, 'taxOverrides' | 'deductions' | 'earnings'>,
    value: string,
  ) {
    setPayrollForm((prev) => {
      const next = { ...prev, [field]: value };
      if (field === 'employeeId') {
        const emp = employees.find((e) => e.id === value);
        next.earnings = defaultEarningsFor(emp);
        next.taxOverrides = []; // overrides belong to one employee's check
      }
      return next;
    });
  }

  // ---- Earnings rows ----

  function updateEarningRow(idx: number, field: keyof EarningRow, value: string) {
    setPayrollForm((prev) => {
      const earnings = [...prev.earnings];
      const row = { ...earnings[idx], [field]: value };
      // Auto-calc amount = hours x rate when both present.
      if (field === 'hours' || field === 'rate') {
        const h = toDecimalSafe(row.hours);
        const r = toDecimalSafe(row.rate);
        if (row.hours && row.rate) row.amount = h.times(r).toFixed(2);
      }
      earnings[idx] = row;
      return { ...prev, earnings };
    });
  }

  function addEarningRow(kind: EarningKind = 'regular') {
    setPayrollForm((prev) => {
      const emp = employees.find((e) => e.id === prev.employeeId);
      let rate = '';
      if (emp?.payType === 'hourly') {
        rate =
          kind === 'overtime'
            ? toDecimalSafe(emp.payRate).times('1.5').toFixed(2)
            : emp.payRate;
      }
      return {
        ...prev,
        earnings: [...prev.earnings, { kind, hours: '', rate, amount: '' }],
      };
    });
  }

  function removeEarningRow(idx: number) {
    setPayrollForm((prev) => ({
      ...prev,
      earnings: prev.earnings.filter((_, i) => i !== idx),
    }));
  }

  // ---- Calculated taxes: overrides by tax payroll item ----

  /** Body shared by the preview and the post: the server always calculates the taxes. */
  function paycheckBody(form: PayrollFormState) {
    return {
      employeeId: form.employeeId,
      payDate: form.payDate,
      periodStart: form.periodStart || undefined,
      periodEnd: form.periodEnd || undefined,
      periodsPerYear: Number(form.periodsPerYear) || 26,
      earnings: form.earnings
        .filter((e) => Number(e.amount) > 0)
        .map((e) => ({
          kind: e.kind,
          hours: e.hours || undefined,
          rate: e.rate || undefined,
          amount: e.amount,
          payrollItemId: e.payrollItemId || undefined,
        })),
      deductions: form.deductions
        .filter((d) => d.name.trim() && Number(d.amount) > 0)
        .map((d) => ({
          kind: 'deduction',
          name: d.name.trim(),
          amount: d.amount,
          payrollItemId: d.payrollItemId || undefined,
        })),
      taxOverrides: form.taxOverrides
        .filter((o) => o.payrollItemId && o.amount !== '' && Number(o.amount) >= 0)
        .map((o) => ({ payrollItemId: o.payrollItemId, amount: o.amount })),
    };
  }

  /** The active tax item that overrides a calculated line's tracking type (if any). */
  function taxItemForTracking(tracking: string | null, kind: string): PayrollItem | undefined {
    if (!tracking) return undefined;
    const itemKind = kind === 'tax' ? 'tax' : 'employer_contribution';
    return payrollItems.find((i) => i.isActive && i.kind === itemKind && i.taxTracking === tracking);
  }

  function setTaxOverride(payrollItemId: string, amount: string | null) {
    setPayrollForm((prev) => {
      const rest = prev.taxOverrides.filter((o) => o.payrollItemId !== payrollItemId);
      return {
        ...prev,
        taxOverrides: amount === null ? rest : [...rest, { payrollItemId, amount }],
      };
    });
  }

  // Recalculate on the server whenever the check changes (debounced).
  useEffect(() => {
    if (!payrollOpen) return;
    const body = paycheckBody(payrollForm);
    if (!body.employeeId || !body.payDate || body.earnings.length === 0) {
      setPayrollPreview(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewing(true);
    const t = setTimeout(async () => {
      try {
        const res = await api.post<PaycheckPreview>('/api/payroll?preview=true', body);
        if (!cancelled) { setPayrollPreview(res); setPreviewError(null); }
      } catch (err) {
        if (!cancelled) {
          setPayrollPreview(null);
          setPreviewError(err instanceof ApiError ? err.message : 'Could not calculate this paycheck');
        }
      } finally {
        if (!cancelled) setPreviewing(false);
      }
    }, 350);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payrollOpen, payrollForm]);

  // The paid employee's leave balances, for the Sick Pay / Vacation Pay lines.
  useEffect(() => {
    setPayrollLeave(null);
    if (!payrollOpen || !payrollForm.employeeId) return;
    let cancelled = false;
    api
      .get<AccrualRow[]>(`/api/payroll/accruals?employeeId=${encodeURIComponent(payrollForm.employeeId)}`)
      .then((rows) => { if (!cancelled) setPayrollLeave(rows[0] ?? null); })
      .catch(() => { /* the balances are a hint; the check can still be run */ });
    return () => { cancelled = true; };
  }, [payrollOpen, payrollForm.employeeId]);

  function updateDeductionLine(idx: number, field: 'name' | 'amount', value: string) {
    setPayrollForm((prev) => {
      const deductions = [...prev.deductions];
      deductions[idx] = { ...deductions[idx], [field]: value };
      return { ...prev, deductions };
    });
  }

  function addDeductionLine() {
    setPayrollForm((prev) => ({
      ...prev,
      deductions: [...prev.deductions, { name: '', amount: '' }],
    }));
  }

  function removeDeductionLine(idx: number) {
    setPayrollForm((prev) => ({
      ...prev,
      deductions: prev.deductions.filter((_, i) => i !== idx),
    }));
  }

  async function handleRunPayroll() {
    if (!payrollForm.employeeId) { toast('Select an employee', 'danger'); return; }
    if (!payrollForm.payDate) { toast('Pay date is required', 'danger'); return; }
    const earningRows = payrollForm.earnings.filter((e) => Number(e.amount) > 0);
    if (earningRows.length === 0) {
      toast('Add at least one earnings line with an amount', 'danger'); return;
    }
    if (previewError) { toast(previewError, 'danger'); return; }

    setPayrollSaving(true);
    try {
      // No tax lines are sent: the server calculates withholding and employer taxes exactly
      // like a pay run; changes ride along as overrides keyed by tax payroll item.
      const posted = await api.post<{ warning?: string; toPrint?: boolean } | null>('/api/payroll', {
        ...paycheckBody(payrollForm),
        ...(payrollToPrint ? { toPrint: true } : {}),
      });
      toast(posted?.toPrint ? 'Paycheck posted to GL; print it from Print Checks' : 'Paycheck posted to GL', 'success');
      setPayrollOpen(false);
      await fetchAll();
      // The employee already had a check for this pay date (lib/services/payroll.ts
      // samePayDateWarning): shown in a dialog so it isn't missed like a transient toast.
      if (posted?.warning) setNotice({ title: 'Duplicate Pay Date Warning', body: posted.warning });
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to run payroll', 'danger');
    } finally {
      setPayrollSaving(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Void paycheck
  // ---------------------------------------------------------------------------

  async function handleVoidPaycheck() {
    const pc = pendingVoid;
    if (!pc) return;
    setVoidingId(pc.id);
    try {
      const voided = await api.del<{ liabilityNotice?: string } | null>(`/api/payroll/${pc.id}`);
      toast('Paycheck voided', 'success');
      setPendingVoid(null);
      await fetchAll();
      // Its taxes may already have been paid: shown in a dialog so it isn't missed like a transient toast.
      if (voided?.liabilityNotice) setNotice({ title: 'Payroll Liabilities Notice', body: voided.liabilityNotice });
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to void paycheck', 'danger');
    } finally {
      setVoidingId(null);
    }
  }

  // ---------------------------------------------------------------------------
  // Payroll items
  // ---------------------------------------------------------------------------

  function openAddItemModal() {
    setItemEditId(null);
    setItemForm(EMPTY_ITEM_FORM);
    setItemOpen(true);
  }

  function openEditItemModal(item: PayrollItem) {
    setItemEditId(item.id);
    setItemForm({
      name: item.name,
      kind: item.kind,
      pretax: item.pretax,
      taxTracking: item.taxTracking ?? defaultTrackingFor(item.kind),
      expenseAccountId: item.expenseAccountId ?? '',
      liabilityAccountId: item.liabilityAccountId ?? '',
      calcBasis: item.calcBasis ?? '',
      defaultRate: item.defaultRate ?? '',
    });
    setItemOpen(true);
  }

  async function handleSaveItem() {
    if (!itemForm.name.trim()) { toast('Item name is required', 'danger'); return; }
    const sides = KIND_SIDES[itemForm.kind];
    if (sides.expense && !itemForm.expenseAccountId) {
      toast('This item kind needs an expense account', 'danger'); return;
    }
    if (sides.liability && !itemForm.liabilityAccountId) {
      toast('This item kind needs a liability account', 'danger'); return;
    }
    setItemSaving(true);
    try {
      const body = {
        name: itemForm.name.trim(),
        taxTracking: itemForm.kind === 'earning' ? null : itemForm.taxTracking || null,
        expenseAccountId: itemForm.expenseAccountId || null,
        liabilityAccountId: itemForm.liabilityAccountId || null,
        calcBasis: itemForm.calcBasis || null,
        defaultRate: itemForm.defaultRate || null,
      };
      if (itemEditId) {
        await api.patch(`/api/payroll-items/${itemEditId}`, body);
        toast('Payroll item updated', 'success');
      } else {
        await api.post('/api/payroll-items', { ...body, kind: itemForm.kind });
        toast('Payroll item created', 'success');
      }
      setItemOpen(false);
      await fetchAll();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to save payroll item', 'danger');
    } finally {
      setItemSaving(false);
    }
  }

  async function toggleItemActive(item: PayrollItem) {
    try {
      await api.patch(`/api/payroll-items/${item.id}`, { isActive: !item.isActive });
      toast(`Payroll item ${item.isActive ? 'deactivated' : 'reactivated'}`, 'success');
      await fetchAll();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to update payroll item', 'danger');
    }
  }

  /** Deduction row: picking a payroll item sets name/GL mapping and prefills a fixed default. */
  function selectDeductionItem(idx: number, itemId: string) {
    setPayrollForm((prev) => {
      const deductions = [...prev.deductions];
      const item = payrollItems.find((i) => i.id === itemId);
      if (!item) {
        deductions[idx] = { ...deductions[idx], payrollItemId: undefined };
      } else {
        let amount = deductions[idx].amount;
        if (!amount && item.calcBasis === 'fixed' && item.defaultRate) {
          amount = toDecimalSafe(item.defaultRate).toFixed(2);
        } else if (!amount && item.calcBasis === 'percent' && item.defaultRate) {
          amount = computeGross(prev.earnings)
            .times(toDecimalSafe(item.defaultRate))
            .dividedBy(100)
            .toFixed(2);
        }
        deductions[idx] = { name: item.name, amount, payrollItemId: item.id };
      }
      return { ...prev, deductions };
    });
  }

  // ---------------------------------------------------------------------------
  // Derived values
  // ---------------------------------------------------------------------------

  function accountLabel(id: string | null): string {
    if (!id) return '—';
    const a = accounts.find((x) => x.id === id);
    return a ? `${a.code} ${a.name}` : '—';
  }

  const grossPreview = computeGross(payrollForm.earnings).toFixed(2);
  const netPreview = payrollPreview?.netPay ?? null;
  const netIsNegative = !!previewError && /negative|exceed/i.test(previewError);

  const selectedEmployee = employees.find((e) => e.id === payrollForm.employeeId);

  const [empSearch, setEmpSearch] = useState('');
  const [payTypeFilter, setPayTypeFilter] = useState<string>('');
  const visibleEmployees = useMemo(() => {
    const base = showInactive ? employees : employees.filter((e) => e.isActive);
    const q = empSearch.trim().toLowerCase();
    return base.filter((e) => {
      if (payTypeFilter && e.payType !== payTypeFilter) return false;
      if (!q) return true;
      return (
        employeeName(e).toLowerCase().includes(q) ||
        (e.email ?? '').toLowerCase().includes(q) ||
        (e.phone ?? '').toLowerCase().includes(q)
      );
    });
  }, [employees, showInactive, empSearch, payTypeFilter]);
  const inactiveCount = employees.filter((e) => !e.isActive).length;

  const [paycheckEmployeeFilter, setPaycheckEmployeeFilter] = useState<string>('');
  const paycheckWithName = useMemo(() => {
    const mapped = paychecks.map((pc) => {
      const emp = employees.find((e) => e.id === pc.employeeId);
      return { ...pc, employeeName: emp ? employeeName(emp) : 'Unknown employee' };
    });
    if (!paycheckEmployeeFilter) return mapped;
    return mapped.filter((pc) => pc.employeeId === paycheckEmployeeFilter);
  }, [paychecks, employees, paycheckEmployeeFilter]);

  const editingEmployee = employees.find((e) => e.id === editId);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Employee Center"
        icon={UserSquare}
        action={
          <div className="flex items-center gap-3">
            <Link href="/pay-runs">
              <Button variant="secondary" title="Batch payroll: run paychecks for several employees at once">
                <CalendarClock className="h-4 w-4" />
                Pay Runs
              </Button>
            </Link>
            <Button variant="secondary" onClick={() => openPayrollModal()} disabled={employees.filter((e) => e.isActive).length === 0}>
              <Play className="h-4 w-4" />
              Run Payroll
            </Button>
            <Button onClick={openAddModal}>
              <Plus className="h-4 w-4" />
              Add Employee
            </Button>
          </div>
        }
      />

      {loadError ? (
        <LoadFailed message={loadError} onRetry={() => void fetchAll()} retrying={loading} />
      ) : (
        <>
      {/* ---- Employees table ---- */}
      <Card className="mb-6">
        <div className="px-5 pt-4 pb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-navy/60 uppercase tracking-wide">Employees</h2>
          <div className="flex flex-wrap items-center gap-3">
            {employees.length > 0 && (
              <>
                <div className="relative w-56">
                  <Search className="h-3.5 w-3.5 text-navy/30 absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
                  <Input
                    aria-label="Search employees"
                    className="pl-8 py-1.5 text-xs"
                    placeholder="Search employees…"
                    value={empSearch}
                    onChange={(e) => setEmpSearch(e.target.value)}
                  />
                </div>
                <Select
                  aria-label="Filter by pay type"
                  className="w-36 py-1.5 text-xs"
                  value={payTypeFilter}
                  onChange={(e) => setPayTypeFilter(e.target.value)}
                >
                  <option value="">All pay types</option>
                  <option value="hourly">Hourly</option>
                  <option value="salary">Salary</option>
                  <option value="commission">Commission</option>
                </Select>
              </>
            )}
            <label className="flex items-center gap-2 text-xs text-navy/60 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showInactive}
                onChange={(e) => setShowInactive(e.target.checked)}
                className="accent-electric"
              />
              Show inactive{inactiveCount > 0 ? ` (${inactiveCount})` : ''}
            </label>
          </div>
        </div>
        {loading ? (
          <div className="p-12 flex justify-center text-electric">
            <Spinner className="h-6 w-6" />
          </div>
        ) : visibleEmployees.length === 0 ? (
          <EmptyState
            icon={UserSquare}
            title={employees.length === 0 ? 'No employees yet' : 'No active employees'}
            message={
              employees.length === 0
                ? 'Add your first employee to start running payroll.'
                : 'Toggle "Show inactive" to see deactivated employees.'
            }
            action={
              employees.length === 0 ? (
                <Button onClick={openAddModal}>
                  <Plus className="h-4 w-4" /> Add Employee
                </Button>
              ) : undefined
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>Email</Th>
                <Th>Pay Type</Th>
                <Th numeric>Pay Rate</Th>
                <Th>SSN</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {visibleEmployees.map((emp) => (
                <Tr
                  key={emp.id}
                  data-quick-report={quickReportHref('employee', emp.id)}
                  onDoubleClick={() => openEditModal(emp)}
                  title="Double-click to edit employee; Ctrl+Q for QuickReport"
                  className="cursor-pointer"
                >
                  <Td className="font-semibold text-navy">{employeeName(emp)}</Td>
                  <Td className="text-navy/70">{emp.email ?? '-'}</Td>
                  <Td className="text-navy/70">{PAY_TYPE_LABELS[emp.payType] ?? emp.payType}</Td>
                  <Td numeric className="text-navy">
                    {formatCurrency(emp.payRate)}
                    {emp.payType === 'hourly' && <span className="text-navy/40 text-xs ml-1">/hr</span>}
                  </Td>
                  <Td className="font-mono text-navy/60 text-xs">
                    {emp.ssnLast4 ? `•••-••-${emp.ssnLast4}` : '—'}
                  </Td>
                  <Td>
                    {emp.isActive ? (
                      <Badge tone="success">Active</Badge>
                    ) : (
                      <Badge tone="neutral">Inactive</Badge>
                    )}
                  </Td>
                  <Td className="text-right whitespace-nowrap">
                    <div className="inline-flex items-center justify-end gap-0.5" onDoubleClick={(e) => e.stopPropagation()}>
                      <Link
                        href={quickReportHref('employee', emp.id)}
                        className="inline-flex items-center justify-center rounded-lg px-2 py-1.5 text-navy/50 hover:text-electric hover:bg-navy/[.06] transition-colors"
                        title="Employee QuickReport (Ctrl+Q)"
                        aria-label={`QuickReport for ${employeeName(emp)}`}
                      >
                        <FileText className="h-4 w-4" />
                      </Link>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openEditModal(emp)}
                        title="Edit employee"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        Edit
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openPayrollModal(emp.id)}
                        disabled={!emp.isActive}
                        title="Run paycheck for this employee"
                      >
                        <Play className="h-3.5 w-3.5" />
                        Paycheck
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        title="Set this employee's self-service portal password"
                        onClick={() => openPortalModal(emp)}
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                        Portal
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => handleToggleActive(emp)}
                        title={emp.isActive ? 'Deactivate employee' : 'Reactivate employee'}
                      >
                        {emp.isActive ? (
                          <><Ban className="h-3.5 w-3.5" /> Deactivate</>
                        ) : (
                          <><RotateCcw className="h-3.5 w-3.5" /> Reactivate</>
                        )}
                      </Button>
                    </div>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* ---- Recent paychecks table ---- */}
      <Card>
        <div className="px-5 pt-4 pb-2 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-navy/60 uppercase tracking-wide">Recent Paychecks</h2>
          {paychecks.length > 0 && employees.length > 0 && (
            <Select
              aria-label="Filter paychecks by employee"
              className="w-52 py-1.5 text-xs"
              value={paycheckEmployeeFilter}
              onChange={(e) => setPaycheckEmployeeFilter(e.target.value)}
            >
              <option value="">All employees</option>
              {employees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {employeeName(emp)}{emp.isActive ? '' : ' (inactive)'}
                </option>
              ))}
            </Select>
          )}
        </div>
        {loading ? (
          <div className="p-8 flex justify-center text-electric">
            <Spinner className="h-6 w-6" />
          </div>
        ) : paycheckWithName.length === 0 ? (
          <div className="p-8 text-center text-navy/40 text-sm">
            {paycheckEmployeeFilter ? (
              <>
                No paychecks for this employee.{' '}
                <button
                  type="button"
                  className="font-semibold text-electric hover:underline"
                  onClick={() => setPaycheckEmployeeFilter('')}
                >
                  Show all
                </button>
              </>
            ) : (
              'No paychecks yet.'
            )}
          </div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Employee</Th>
                <Th>Pay Date</Th>
                <Th>Period</Th>
                <Th numeric>Gross</Th>
                <Th numeric>Taxes</Th>
                <Th numeric>Deductions</Th>
                <Th numeric>Net Pay</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {paycheckWithName.map((pc) => (
                <Tr key={pc.id} className={pc.isVoid ? 'opacity-60' : undefined}>
                  <Td className="font-semibold text-navy">{pc.employeeName}</Td>
                  <Td className="text-navy/70">{formatDate(pc.payDate)}</Td>
                  <Td className="text-navy/50 text-xs">
                    {pc.periodStart && pc.periodEnd
                      ? `${formatDate(pc.periodStart)} – ${formatDate(pc.periodEnd)}`
                      : '-'}
                  </Td>
                  <Td numeric className="text-navy">{formatCurrency(pc.grossPay)}</Td>
                  <Td numeric className="text-navy/70">{formatCurrency(pc.totalTaxes)}</Td>
                  <Td numeric className="text-navy/70">{formatCurrency(pc.totalDeductions)}</Td>
                  <Td numeric className="font-semibold text-navy">{formatCurrency(pc.netPay)}</Td>
                  <Td>
                    {pc.isVoid ? (
                      <Badge tone="void">Void</Badge>
                    ) : pc.postedEntryId ? (
                      <Badge tone="success">Posted</Badge>
                    ) : (
                      <Badge tone="neutral">Draft</Badge>
                    )}
                  </Td>
                  <Td className="text-right whitespace-nowrap">
                    {pc.postedEntryId && (
                      <Link
                        href={`/journal?focus=${encodeURIComponent(pc.postedEntryId)}`}
                        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium text-electric hover:bg-navy/[.06] active:bg-navy/10 transition align-middle"
                        title="View posted journal entry (GL)"
                      >
                        <NotebookPen className="h-3.5 w-3.5" />
                        Journal
                      </Link>
                    )}
                    {!pc.isVoid && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setEditPaycheck({ id: pc.id, employeeName: pc.employeeName })}
                        title="Correct this paycheck"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        Edit
                      </Button>
                    )}
                    {!pc.isVoid && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setPendingVoid(pc)}
                        disabled={voidingId === pc.id}
                        title="Void this paycheck (reverses the GL entry)"
                      >
                        <Ban className="h-3.5 w-3.5" />
                        Void
                      </Button>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* ---- Payroll items table ---- */}
      <Card className="mt-6">
        <div className="px-5 pt-4 pb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-navy/60 uppercase tracking-wide">
            Payroll Items
          </h2>
          <Button variant="ghost" size="sm" onClick={openAddItemModal}>
            <Plus className="h-3.5 w-3.5" />
            Add Item
          </Button>
        </div>
        {loading ? (
          <div className="p-8 flex justify-center text-electric">
            <Spinner className="h-6 w-6" />
          </div>
        ) : payrollItems.length === 0 ? (
          <EmptyState
            icon={ListChecks}
            title="No payroll items"
            message="Payroll items map earnings, taxes, deductions and garnishments to GL accounts. Defaults are seeded automatically on first load."
            action={
              <Button onClick={openAddItemModal}>
                <Plus className="h-4 w-4" /> Add Payroll Item
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>Kind</Th>
                <Th>Tax Treatment</Th>
                <Th>Expense Account</Th>
                <Th>Liability Account</Th>
                <Th numeric>Default</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {payrollItems.map((item) => (
                <Tr key={item.id} className={item.isActive ? undefined : 'opacity-60'}>
                  <Td className="font-semibold text-navy">{item.name}</Td>
                  <Td className="text-navy/70">{ITEM_KIND_LABELS[item.kind]}</Td>
                  <Td>
                    {item.kind === 'deduction' ? (
                      item.taxTracking && item.taxTracking !== 'none'
                        ? <Badge tone="info">{trackingLabel(item.taxTracking)}</Badge>
                        : <Badge tone="neutral">Post-tax</Badge>
                    ) : item.kind === 'garnishment' ? (
                      <Badge tone="warning">Post-tax</Badge>
                    ) : item.taxTracking ? (
                      <span className="text-navy/70 text-sm">{trackingLabel(item.taxTracking)}</span>
                    ) : item.kind === 'tax' ? (
                      <Badge tone="warning">Needs a tax type</Badge>
                    ) : (
                      <span className="text-navy/30">—</span>
                    )}
                  </Td>
                  <Td className="text-navy/70 text-sm">{accountLabel(item.expenseAccountId)}</Td>
                  <Td className="text-navy/70 text-sm">{accountLabel(item.liabilityAccountId)}</Td>
                  <Td numeric className="text-navy/70 font-mono text-sm">
                    {item.defaultRate
                      ? item.calcBasis === 'percent'
                        ? `${toDecimalSafe(item.defaultRate).toFixed(2)}%`
                        : formatCurrency(item.defaultRate)
                      : '—'}
                  </Td>
                  <Td>
                    {item.isActive ? (
                      <Badge tone="success">Active</Badge>
                    ) : (
                      <Badge tone="neutral">Inactive</Badge>
                    )}
                  </Td>
                  <Td className="text-right whitespace-nowrap">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => openEditItemModal(item)}
                      title="Edit payroll item"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => toggleItemActive(item)}
                      title={item.isActive ? 'Deactivate item' : 'Reactivate item'}
                    >
                      {item.isActive ? (
                        <><Ban className="h-3.5 w-3.5" /> Deactivate</>
                      ) : (
                        <><RotateCcw className="h-3.5 w-3.5" /> Reactivate</>
                      )}
                    </Button>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
        </>
      )}

      {/* ---- Payroll Item Modal (add / edit) ---- */}
      <Modal
        open={itemOpen}
        onClose={() => setItemOpen(false)}
        title={itemEditId ? 'Edit Payroll Item' : 'Add Payroll Item'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setItemOpen(false)} disabled={itemSaving}>
              Cancel
            </Button>
            <Button onClick={handleSaveItem} loading={itemSaving}>
              {itemEditId ? 'Save Changes' : 'Create Item'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="piName">Name *</Label>
              <Input
                id="piName"
                autoFocus
                placeholder="e.g. Dental Insurance"
                value={itemForm.name}
                onChange={(e) => setItemForm((p) => ({ ...p, name: e.target.value }))}
              />
            </div>
            <div>
              <Label htmlFor="piKind">Kind *</Label>
              <Select
                id="piKind"
                value={itemForm.kind}
                disabled={!!itemEditId}
                onChange={(e) =>
                  setItemForm((p) => ({
                    ...p,
                    kind: e.target.value as PayrollItemKind,
                    pretax: false,
                    taxTracking: defaultTrackingFor(e.target.value as PayrollItemKind),
                  }))
                }
              >
                {(Object.keys(ITEM_KIND_LABELS) as PayrollItemKind[]).map((k) => (
                  <option key={k} value={k}>{ITEM_KIND_LABELS[k]}</option>
                ))}
              </Select>
              {itemEditId && (
                <p className="text-[11px] text-navy/40 mt-1">Kind cannot change after creation.</p>
              )}
            </div>
          </div>

          {(itemForm.kind === 'deduction' || itemForm.kind === 'tax' || itemForm.kind === 'employer_contribution') && (
            <div>
              <Label htmlFor="piTracking">Tax tracking type *</Label>
              <Select
                id="piTracking"
                value={itemForm.taxTracking}
                onChange={(e) => setItemForm((p) => ({ ...p, taxTracking: e.target.value }))}
              >
                {trackingChoicesFor(itemForm.kind).map((t) => (
                  <option key={t} value={t}>{TAX_TRACKING_LABELS[t]}</option>
                ))}
              </Select>
              <p className="text-[11px] text-navy/40 mt-1">
                {itemForm.kind === 'deduction'
                  ? '401(k), 403(b) and 457(b) lower income-tax wages only. Section 125 items also lower Social Security, Medicare and unemployment wages. This also sets the W-2 box.'
                  : 'Decides which W-2, 941 and 940 line this amount is reported on.'}
              </p>
            </div>
          )}
          {itemForm.kind === 'garnishment' && (
            <p className="text-xs text-navy/50">
              Garnishments are always withheld AFTER taxes and credited to their own liability account.
            </p>
          )}

          <div className="grid grid-cols-2 gap-3">
            {KIND_SIDES[itemForm.kind].expense && (
              <div>
                <Label htmlFor="piExpense">Expense Account *</Label>
                <Select
                  id="piExpense"
                  value={itemForm.expenseAccountId}
                  onChange={(e) => setItemForm((p) => ({ ...p, expenseAccountId: e.target.value }))}
                >
                  <option value="">Select account…</option>
                  {accounts.filter((a) => a.type === 'expense').map((a) => (
                    <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                  ))}
                </Select>
              </div>
            )}
            {KIND_SIDES[itemForm.kind].liability && (
              <div>
                <Label htmlFor="piLiability">Liability Account *</Label>
                <Select
                  id="piLiability"
                  value={itemForm.liabilityAccountId}
                  onChange={(e) => setItemForm((p) => ({ ...p, liabilityAccountId: e.target.value }))}
                >
                  <option value="">Select account…</option>
                  {accounts.filter((a) => a.type === 'liability').map((a) => (
                    <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                  ))}
                </Select>
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="piCalc">Calculation</Label>
              <Select
                id="piCalc"
                value={itemForm.calcBasis}
                onChange={(e) =>
                  setItemForm((p) => ({ ...p, calcBasis: e.target.value as '' | 'fixed' | 'percent' }))
                }
              >
                <option value="">None (entered per check)</option>
                <option value="fixed">Fixed amount per check</option>
                <option value="percent">Percent of gross</option>
              </Select>
            </div>
            <div>
              <Label htmlFor="piRate">
                Default {itemForm.calcBasis === 'percent' ? 'Rate (%)' : 'Amount'}
              </Label>
              <Input
                id="piRate"
                type="number"
                min="0"
                step="0.01"
                placeholder={itemForm.calcBasis === 'percent' ? 'e.g. 6.2' : '0.00'}
                value={itemForm.defaultRate}
                onChange={(e) => setItemForm((p) => ({ ...p, defaultRate: e.target.value }))}
              />
            </div>
          </div>
        </div>
      </Modal>

      {/* ---- Add Employee Modal ---- */}
      <Modal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add Employee"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAddOpen(false)} disabled={addSaving}>
              Cancel
            </Button>
            <Button onClick={handleAdd} loading={addSaving}>
              Create Employee
            </Button>
          </>
        }
      >
        <EmployeeForm
          form={addForm}
          onChange={updateAddForm}
          onLocalTaxes={(rows) => setAddForm((prev) => ({ ...prev, localTaxes: rows }))}
          showPayrollInfo
          wcCodes={wcCodes}
        />
      </Modal>

      {/* ---- Edit Employee Modal ---- */}
      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title={editingEmployee ? `Edit ${employeeName(editingEmployee)}` : 'Edit Employee'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditOpen(false)} disabled={editSaving}>
              Cancel
            </Button>
            <Button onClick={handleEditSave} loading={editSaving}>
              Save Changes
            </Button>
          </>
        }
      >
        <EmployeeForm
          form={editForm}
          onChange={updateEditForm}
          onLocalTaxes={(rows) => setEditForm((prev) => ({ ...prev, localTaxes: rows }))}
          ssnLast4={editingEmployee?.ssnLast4}
          showPayrollInfo
          wcCodes={wcCodes}
        />

        {/* ---- Leave accruals (saved separately via PUT /api/payroll/accruals) ---- */}
        <div className="border-t border-slate-200 pt-3 mt-4">
          <div className="flex items-center justify-between mb-3">
            <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide">
              Leave Accruals
            </p>
            {accrualRow?.hasPolicy && (
              <span
                className="text-[11px] text-navy/40"
                title="Starting balance, plus hours accrued on paychecks after the as-of date, less Sick Pay and Vacation Pay hours taken on them"
              >
                Current: sick {accrualRow.sick.balance} hrs ({accrualRow.sick.used} taken) · vacation{' '}
                {accrualRow.vacation.balance} hrs ({accrualRow.vacation.used} taken)
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="accSickRate">
                Sick Accrual ({editingEmployee?.payType === 'hourly' ? 'hrs / hour worked' : 'hrs / paycheck'})
              </Label>
              <Input
                id="accSickRate"
                type="number"
                min="0"
                step="0.01"
                placeholder="e.g. 0.04"
                value={accrualForm.sickRate}
                onChange={(e) => updateAccrualForm('sickRate', e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="accVacRate">
                Vacation Accrual ({editingEmployee?.payType === 'hourly' ? 'hrs / hour worked' : 'hrs / paycheck'})
              </Label>
              <Input
                id="accVacRate"
                type="number"
                min="0"
                step="0.01"
                placeholder="e.g. 0.06"
                value={accrualForm.vacRate}
                onChange={(e) => updateAccrualForm('vacRate', e.target.value)}
              />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-3 mt-3">
            <div>
              <Label htmlFor="accSickBal">Sick Starting (hrs)</Label>
              <Input
                id="accSickBal"
                type="number"
                step="0.01"
                placeholder="0"
                value={accrualForm.sickBalance}
                onChange={(e) => updateAccrualForm('sickBalance', e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="accVacBal">Vacation Starting (hrs)</Label>
              <Input
                id="accVacBal"
                type="number"
                step="0.01"
                placeholder="0"
                value={accrualForm.vacBalance}
                onChange={(e) => updateAccrualForm('vacBalance', e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="accAsOf">Balances As Of</Label>
              <Input
                id="accAsOf"
                type="date"
                value={accrualForm.asOf}
                onChange={(e) => updateAccrualForm('asOf', e.target.value)}
              />
            </div>
          </div>
          <div className="flex items-center justify-between mt-3">
            <p className="text-[11px] text-navy/40 pr-3">
              Paychecks after the as-of date accrue on top of the starting balances; Sick Pay and
              Vacation Pay hours on those paychecks come off them. Leave every field blank and save
              to clear the policy.
            </p>
            <Button variant="secondary" size="sm" onClick={handleSaveAccruals} loading={accrualSaving}>
              Save Accruals
            </Button>
          </div>
        </div>
        <AttachmentPanel className="mt-4" entityType="employee" entityId={editId} />

        {/* ---- Dated notes (QB Employee Center "Notes"); each note saves on its own ---- */}
        {editId && <EntityNotes entityType="employee" entityId={editId} />}
      </Modal>

      {/* ---- Run Payroll Modal ---- */}
      <Modal
        open={payrollOpen}
        onClose={() => setPayrollOpen(false)}
        size="lg"
        title="Run Payroll"
        footer={
          <>
            <Button variant="secondary" onClick={() => setPayrollOpen(false)} disabled={payrollSaving}>
              Cancel
            </Button>
            <Button
              onClick={handleRunPayroll}
              disabled={netIsNegative || !!previewError || previewing || !payrollPreview}
              loading={payrollSaving}
            >
              Post Paycheck
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          {/* Employee selector */}
          <div>
            <Label htmlFor="prEmployee">Employee *</Label>
            <Select
              id="prEmployee"
              autoFocus
              value={payrollForm.employeeId}
              onChange={(e) => updatePayrollField('employeeId', e.target.value)}
            >
              {employees.filter((e) => e.isActive).map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {employeeName(emp)} ({PAY_TYPE_LABELS[emp.payType]} — {formatCurrency(emp.payRate)})
                </option>
              ))}
            </Select>
          </div>

          {/* Dates */}
          <div className="grid grid-cols-4 gap-3">
            <div>
              <Label htmlFor="prPayDate">Pay Date *</Label>
              <Input
                id="prPayDate"
                type="date"
                value={payrollForm.payDate}
                onChange={(e) => updatePayrollField('payDate', e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="prPeriodStart">Period Start</Label>
              <Input
                id="prPeriodStart"
                type="date"
                value={payrollForm.periodStart}
                onChange={(e) => updatePayrollField('periodStart', e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="prPeriodEnd">Period End</Label>
              <Input
                id="prPeriodEnd"
                type="date"
                value={payrollForm.periodEnd}
                onChange={(e) => updatePayrollField('periodEnd', e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="prFrequency">How often paid</Label>
              <Select
                id="prFrequency"
                value={payrollForm.periodsPerYear}
                onChange={(e) => updatePayrollField('periodsPerYear', e.target.value)}
              >
                {PAY_FREQUENCIES.map((f) => (
                  <option key={f.value} value={f.value}>{f.label}</option>
                ))}
              </Select>
            </div>
          </div>

          {/* Earnings rows */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <Label>Earnings *</Label>
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => addEarningRow('overtime')}
                  className="text-xs text-electric hover:underline"
                  title={selectedEmployee?.payType === 'hourly'
                    ? `Overtime at 1.5x rate (${formatCurrency(toDecimalSafe(selectedEmployee.payRate).times('1.5').toFixed(2))}/hr)`
                    : 'Add an overtime line'}
                >
                  + Overtime (1.5x)
                </button>
                <button
                  type="button"
                  onClick={() => addEarningRow('regular')}
                  className="text-xs text-electric hover:underline"
                >
                  + Add line
                </button>
              </div>
            </div>
            <div className="grid grid-cols-[1fr_1fr_4.5rem_5.5rem_6.5rem_1rem] gap-2 mb-1 text-[11px] text-navy/40 font-medium px-1">
              <span>Type</span>
              <span title="The payroll item decides which expense account the wages post to">Wage item</span>
              <span>Hours</span>
              <span>Rate</span>
              <span className="text-right">Amount</span>
              <span />
            </div>
            {payrollForm.earnings.map((row, idx) => (
              <div key={idx} className="grid grid-cols-[1fr_1fr_4.5rem_5.5rem_6.5rem_1rem] gap-2 mb-2 items-center">
                <Select
                  aria-label="Earning type"
                  value={row.kind}
                  onChange={(e) => updateEarningRow(idx, 'kind', e.target.value)}
                >
                  {(Object.keys(EARNING_LABELS) as EarningKind[]).map((k) => (
                    <option key={k} value={k}>{EARNING_LABELS[k]}</option>
                  ))}
                </Select>
                <Select
                  aria-label="Wage item"
                  value={row.payrollItemId ?? ''}
                  onChange={(e) => updateEarningRow(idx, 'payrollItemId', e.target.value)}
                  title="Payroll item: the wages post to its expense account"
                >
                  <option value="">Default account</option>
                  {payrollItems
                    .filter((i) => i.kind === 'earning' && (i.isActive || i.id === row.payrollItemId))
                    .map((i) => (
                      <option key={i.id} value={i.id}>{i.name}</option>
                    ))}
                </Select>
                <Input
                  aria-label="Hours"
                  type="number"
                  min="0"
                  step="0.25"
                  placeholder="hrs"
                  value={row.hours}
                  onChange={(e) => updateEarningRow(idx, 'hours', e.target.value)}
                />
                <Input
                  aria-label="Rate"
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="rate"
                  value={row.rate}
                  onChange={(e) => updateEarningRow(idx, 'rate', e.target.value)}
                />
                <Input
                  aria-label="Amount"
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="0.00"
                  value={row.amount}
                  onChange={(e) => updateEarningRow(idx, 'amount', e.target.value)}
                  className="text-right"
                />
                <button
                  type="button"
                  onClick={() => removeEarningRow(idx)}
                  className="text-red-400 hover:text-red-600 transition-colors"
                  title="Remove line"
                >
                  <MinusCircle className="h-4 w-4" />
                </button>
              </div>
            ))}
            {payrollForm.earnings.some((e) => e.kind === 'sick' || e.kind === 'vacation') && (
              <p className="text-xs text-navy/60 mb-1" data-leave-hint>
                Sick Pay and Vacation Pay need the hours taken: they come off the employee&apos;s balance.{' '}
                {payrollLeave?.hasPolicy
                  ? `Balance now: sick ${payrollLeave.sick.balance} hrs, vacation ${payrollLeave.vacation.balance} hrs.`
                  : 'No leave accrual is set up for this employee (Edit > Leave Accruals).'}
              </p>
            )}
            <p className="text-xs text-navy/50 text-right font-medium">
              Gross: <span className="font-mono">{formatCurrency(grossPreview)}</span>
            </p>
          </div>

          {/* Taxes: calculated by the server (same as a pay run); change one by its tax item */}
          <TaxPreviewSection
            preview={payrollPreview}
            previewing={previewing}
            error={previewError}
            overrides={payrollForm.taxOverrides}
            payrollItems={payrollItems}
            taxItemForTracking={taxItemForTracking}
            onOverride={setTaxOverride}
          />

          {/* Deduction lines — may reference a payroll item (GL mapping / pre-tax) */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <Label>Deductions</Label>
              <button
                type="button"
                onClick={addDeductionLine}
                className="text-xs text-electric hover:underline"
              >
                + Add line
              </button>
            </div>
            {payrollForm.deductions.length === 0 && (
              <p className="text-xs text-navy/40 italic">No deduction lines.</p>
            )}
            {payrollForm.deductions.map((line, idx) => {
              const item = payrollItems.find((i) => i.id === line.payrollItemId);
              return (
                <div key={idx} className="flex gap-2 mb-2 items-center">
                  <Select
                    value={line.payrollItemId ?? ''}
                    onChange={(e) => selectDeductionItem(idx, e.target.value)}
                    className="w-44"
                    title="Payroll item — maps the deduction to its GL liability account"
                  >
                    <option value="">Custom (after-tax)…</option>
                    {payrollItems
                      .filter((i) => i.isActive && (i.kind === 'deduction' || i.kind === 'garnishment'))
                      .map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.name}{i.kind === 'garnishment' ? ' (garnishment)' : i.pretax ? ' (pre-tax)' : ''}
                        </option>
                      ))}
                  </Select>
                  <Input
                    placeholder="Description"
                    value={line.name}
                    onChange={(e) => updateDeductionLine(idx, 'name', e.target.value)}
                    className="flex-1"
                  />
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="0.00"
                    value={line.amount}
                    onChange={(e) => updateDeductionLine(idx, 'amount', e.target.value)}
                    className="w-28"
                  />
                  {item && item.kind === 'deduction' && item.taxTracking && item.taxTracking !== 'none' && (
                    <Badge tone="info">pre-tax</Badge>
                  )}
                  {item?.kind === 'garnishment' && <Badge tone="warning">post-tax</Badge>}
                  <button
                    type="button"
                    onClick={() => removeDeductionLine(idx)}
                    className="text-red-400 hover:text-red-600 px-1 transition-colors"
                    title="Remove line"
                  >
                    <MinusCircle className="h-4 w-4" />
                  </button>
                </div>
              );
            })}
            <p className="text-[11px] text-navy/40">
              401(k)-type items lower income-tax wages only; Section 125 items (health, dental,
              vision, FSA, HSA) also lower Social Security, Medicare and unemployment wages.
              Custom lines and garnishments come out after tax.
            </p>
          </div>

          {/* Net pay preview */}
          <div className={`rounded-lg p-4 border ${netIsNegative ? 'bg-red-50 border-red-200' : 'bg-slate-50 border-slate-200'}`}>
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-navy/70">Net Pay</span>
              <span className={`text-lg font-bold font-mono ${netIsNegative ? 'text-red-600' : 'text-navy'}`}>
                {netPreview ? formatCurrency(netPreview) : '—'}
              </span>
            </div>
            {selectedEmployee && payrollPreview && (
              <p className="text-xs text-navy/40 mt-1">
                Posts wages of {formatCurrency(payrollPreview.grossPay)} and employer taxes of{' '}
                {formatCurrency(payrollPreview.totalEmployerTaxes)} to expense; withholding,
                deductions and employer taxes to payroll liabilities; net pay from the bank account.
              </p>
            )}
            {netIsNegative && (
              <p className="text-xs text-red-500 mt-1 font-medium">
                Taxes + deductions exceed gross pay. Adjust the amounts before posting.
              </p>
            )}
          </div>

          <label className="flex items-center gap-2 text-sm text-navy/70">
            <input
              type="checkbox"
              className="h-4 w-4 accent-electric"
              checked={payrollToPrint}
              onChange={(e) => setPayrollToPrint(e.target.checked)}
            />
            Print paycheck later (the check number is assigned in Print Checks)
          </label>
        </div>
      </Modal>

      {/* ---- Portal Password Modal ---- */}
      <Modal
        open={!!portalTarget}
        onClose={() => setPortalTarget(null)}
        title={
          portalTarget
            ? `Portal Access — ${employeeName(portalTarget)}`
            : 'Portal Access'
        }
        footer={
          <>
            <Button variant="secondary" onClick={handleRemovePortalAccess} disabled={portalSaving}>
              Remove Access
            </Button>
            <Button
              variant="secondary"
              onClick={() => setPortalTarget(null)}
              disabled={portalSaving}
            >
              Cancel
            </Button>
            <Button
              onClick={handleSetPortalPassword}
              disabled={portalPassword.length < MIN_PASSWORD_LENGTH}
              loading={portalSaving}
            >
              Set Password
            </Button>
          </>
        }
      >
        <p className="text-sm text-navy/60 mb-4">
          Set a password for this employee&apos;s self-service portal. They sign in with their
          email to view pay stubs.
        </p>
        {/* Where they sign in: nothing else in the app tells the owner or the employee (gap F29-05). */}
        <div className="mb-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm" data-portal-address>
          <p className="text-xs font-semibold text-navy/60 mb-1">Give the employee this sign-in address</p>
          {!portalAddrs ? (
            <p className="text-xs text-navy/40">Working out the address…</p>
          ) : (
            portalAddrs.addresses.map((address) => (
              <div key={address} className="flex items-center gap-2 mb-1">
                <code className="flex-1 break-all text-xs text-navy select-all">{address}</code>
                <Button variant="ghost" size="sm" onClick={() => void copyPortalAddress(address)} aria-label={`Copy ${address}`}>
                  Copy
                </Button>
              </div>
            ))
          )}
          {portalAddrs?.reach === 'this-computer' && (
            <p className="text-xs text-amber-700 mt-1">
              This address only works on this computer. For employees to sign in from their own phone or
              computer, turn on <Link href="/multi-user" className="underline">multi-user hosting</Link>{' '}
              (File &gt; Host multi-user access), then open this window again for the address to give them.
            </p>
          )}
          {portalTarget && !portalTarget.email && (
            <p className="text-xs text-amber-700 mt-1">
              This employee has no email address: add one with Edit, as it is their sign-in name.
            </p>
          )}
          {!integratedAppAllowed(prefs.company, 'employeePortal') && (
            <p className="text-xs text-amber-700 mt-1">
              The employee portal is turned off in Preferences &gt; Integrated Applications, so no
              employee can sign in until it is turned on.
            </p>
          )}
        </div>
        <div>
          <Label htmlFor="portalPassword">Portal Password</Label>
          <Input
            id="portalPassword"
            type="password"
            autoFocus
            minLength={MIN_PASSWORD_LENGTH}
            placeholder={`Minimum ${MIN_PASSWORD_LENGTH} characters`}
            value={portalPassword}
            onChange={(e) => setPortalPassword(e.target.value)}
            autoComplete="new-password"
          />
          {portalPassword.length > 0 && portalPassword.length < MIN_PASSWORD_LENGTH && (
            <p className="text-xs text-red-500 mt-1">Password must be at least {MIN_PASSWORD_LENGTH} characters.</p>
          )}
        </div>
      </Modal>

      {/* ---- Deactivate confirmation ---- */}
      <ConfirmDialog
        open={!!pendingDeactivate}
        title="Deactivate employee?"
        message={
          pendingDeactivate
            ? `Deactivate ${employeeName(pendingDeactivate)}? Inactive employees cannot be paid.`
            : undefined
        }
        confirmLabel="Deactivate"
        tone="danger"
        loading={deactivating}
        onConfirm={handleConfirmDeactivate}
        onClose={() => setPendingDeactivate(null)}
      />

      {/* ---- Void paycheck confirmation ---- */}
      <ConfirmDialog
        open={!!pendingVoid}
        title="Void paycheck?"
        message={
          pendingVoid
            ? `Void the ${formatDate(pendingVoid.payDate)} paycheck for ${pendingVoid.employeeName} (net ${formatCurrency(pendingVoid.netPay)})? This reverses the GL posting.`
            : undefined
        }
        confirmLabel="Void"
        tone="danger"
        loading={voidingId !== null}
        onConfirm={handleVoidPaycheck}
        onClose={() => setPendingVoid(null)}
      />

      {/* ---- Payroll notice modal (duplicate pay date / liability notice) ---- */}
      <Modal
        open={!!notice}
        onClose={() => setNotice(null)}
        title={notice?.title ?? 'Notice'}
        confirmChanges={false}
        showReturnLink={false}
        footer={
          <Button autoFocus onClick={() => setNotice(null)}>
            OK
          </Button>
        }
      >
        <p className="text-sm text-navy/70 whitespace-pre-line">{notice?.body}</p>
      </Modal>

      {/* ---- Edit paycheck ---- */}
      <EditPaycheckModal
        paycheckId={editPaycheck?.id ?? null}
        employeeName={editPaycheck?.employeeName ?? ''}
        onClose={() => setEditPaycheck(null)}
        onSaved={() => void fetchAll()}
      />
    </main>
  );
}
