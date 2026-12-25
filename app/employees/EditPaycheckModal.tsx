'use client';

/**
 * Edit a paycheck (QB "Edit Paycheck"). Loads the check's lines, lets the user change the pay
 * date, earnings, deductions and (optionally) the tax amounts, then PATCHes /api/payroll/[id]:
 * the old journal entry is voided and the corrected check posted in one step. The server
 * refuses when the check was cleared in a completed bank reconciliation or its period is closed.
 */
import { useEffect, useRef, useState } from 'react';
import Decimal from 'decimal.js';
import { Button, Input, Label, Modal, Select, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { PaycheckDeductions } from '@/components/PaycheckDeductions';
import {
  deductionLinesForRequest,
  deductionRowsProblem,
  deductionsTotal,
  refreshPercentDeductions,
  type DeductionItem,
  type DeductionRow,
} from '@/lib/paycheckDeductions';
import { earningLineParts } from '@/lib/paycheckEarnings';
import { LEAVE_LINE_LABELS } from '@/lib/payrollLeave';

type EarningKind = 'regular' | 'overtime' | 'bonus' | 'commission' | 'sick' | 'vacation';
interface Line {
  kind: string;
  name: string;
  amount: string;
  payrollItemId: string | null;
  taxTracking?: string | null;
}
interface PaycheckDetail {
  id: string;
  payDate: string;
  periodStart: string | null;
  periodEnd: string | null;
  lines: Line[];
}
interface EarnRow {
  kind: EarningKind;
  hours: string;
  rate: string;
  amount: string;
  payrollItemId: string | null;
}
interface SimpleRow {
  name: string;
  amount: string;
  payrollItemId: string | null;
  /** Tax tracking type kept from the original line so W-2/941 aggregation survives the edit. */
  taxTracking?: string | null;
}

const KINDS: Record<string, EarningKind> = {
  regular: 'regular',
  overtime: 'overtime',
  bonus: 'bonus',
  commission: 'commission',
  'gross pay': 'regular',
  // Leave taken: read back as leave, or saving the check would turn it into regular pay and give
  // the hours back to the balance.
  [LEAVE_LINE_LABELS.sick.toLowerCase()]: 'sick',
  [LEAVE_LINE_LABELS.vacation.toLowerCase()]: 'vacation',
};

const KIND_OPTIONS: Array<[EarningKind, string]> = [
  ['regular', 'Regular'],
  ['overtime', 'Overtime'],
  ['bonus', 'Bonus'],
  ['commission', 'Commission'],
  ['sick', LEAVE_LINE_LABELS.sick],
  ['vacation', LEAVE_LINE_LABELS.vacation],
];

function toEarnRow(l: Line): EarnRow {
  // Hours and rate ride along in the line's name; the rate there is rounded to cents, so it is
  // read back from the amount when the two disagree (lib/paycheckEarnings.ts).
  const parts = earningLineParts(l.name, l.amount);
  return {
    kind: KINDS[parts.label.toLowerCase()] ?? 'regular',
    hours: parts.hours,
    rate: parts.rate,
    amount: l.amount,
    payrollItemId: l.payrollItemId,
  };
}

const sum = (rows: Array<{ amount: string }>) =>
  rows.reduce((s, r) => {
    try {
      return s.plus(new Decimal(r.amount || '0'));
    } catch {
      return s;
    }
  }, new Decimal(0));

/** Gross pay of the earnings as typed: an amount, or hours times rate. */
function grossOf(earnings: EarnRow[]): Decimal {
  return earnings.reduce((s, e) => {
    try {
      if (e.amount) return s.plus(new Decimal(e.amount));
      if (e.hours && e.rate) return s.plus(new Decimal(e.hours).times(e.rate).toDecimalPlaces(2));
    } catch {
      /* ignore partial input */
    }
    return s;
  }, new Decimal(0));
}

/** What a check's taxes depend on, as one text to compare: its gross pay and its deductions. */
function payKey(earnings: EarnRow[], deductions: DeductionRow[]): string {
  const cents = (v: string) => {
    try {
      return new Decimal(v || '0').toFixed(2);
    } catch {
      return v;
    }
  };
  return JSON.stringify([grossOf(earnings).toFixed(2), deductions.map((d) => [d.name, cents(d.amount), d.payrollItemId ?? null])]);
}

export function EditPaycheckModal({
  paycheckId,
  employeeName,
  onClose,
  onSaved,
}: {
  paycheckId: string | null;
  employeeName: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [loaded, setLoaded] = useState<PaycheckDetail | null>(null);
  const [payDate, setPayDate] = useState('');
  const [earnings, setEarnings] = useState<EarnRow[]>([]);
  const [deductions, setDeductions] = useState<DeductionRow[]>([]);
  // Payroll items: a deduction comes out before tax only through its item, so the lines offer them.
  const [items, setItems] = useState<DeductionItem[]>([]);
  useEffect(() => {
    if (!paycheckId) return;
    api
      .get<DeductionItem[]>('/api/payroll-items?includeInactive=true')
      .then(setItems)
      .catch(() => {
        setItems([]);
        // Without the list, a deduction cannot be switched to another item; lines that already
        // have one keep it (components/PaycheckDeductions.tsx).
        toast('The payroll items could not be loaded. Deductions keep the items they have; close and open the paycheck again to pick a different one.', 'danger');
      });
  }, [paycheckId]);
  const [taxes, setTaxes] = useState<SimpleRow[]>([]);
  const [employer, setEmployer] = useState<SimpleRow[]>([]);
  // Off to begin with: the taxes stay as they are on the check. It used to start ticked, so
  // opening an old check to fix its date and saving worked every tax out again from today's W-4
  // and year-to-date pay, without a word and without showing the new net pay.
  const [recalc, setRecalc] = useState(false);
  /** payKey of the check as loaded: tells whether the pay or the deductions were changed. */
  const [originalKey, setOriginalKey] = useState<string | null>(null);
  /** The gross pay the percent deductions were last worked out on (changeEarnings). */
  const percentBase = useRef<Decimal | null>(null);
  const [saving, setSaving] = useState(false);
  const [liabilityNotice, setLiabilityNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!paycheckId) return;
    setLoaded(null);
    // Another paycheck opened (or the window closed) before this one arrived: its answer is
    // dropped, or the window would show one check and save another.
    let current = true;
    api
      .get<PaycheckDetail>(`/api/payroll/${paycheckId}`)
      .then((pc) => {
        if (!current) return;
        setLoaded(pc);
        setPayDate(String(pc.payDate).slice(0, 10));
        const earningRows = pc.lines.filter((l) => l.kind === 'earning').map(toEarnRow);
        setEarnings(earningRows);
        percentBase.current = grossOf(earningRows);
        const simple = (k: string) =>
          pc.lines.filter((l) => l.kind === k).map((l) => ({ name: l.name, amount: l.amount, payrollItemId: l.payrollItemId, taxTracking: l.taxTracking ?? null }));
        setDeductions(
          pc.lines.filter((l) => l.kind === 'deduction').map((l) => ({ name: l.name, amount: l.amount, payrollItemId: l.payrollItemId })),
        );
        setTaxes(simple('tax'));
        setEmployer(simple('employer_contribution'));
        setOriginalKey(
          payKey(
            pc.lines.filter((l) => l.kind === 'earning').map(toEarnRow),
            pc.lines.filter((l) => l.kind === 'deduction').map((l) => ({ name: l.name, amount: l.amount, payrollItemId: l.payrollItemId })),
          ),
        );
        setRecalc(false);
      })
      .catch((err) => {
        if (current) toast(err instanceof ApiError ? err.message : 'Could not load the paycheck.', 'danger');
      });
    return () => {
      current = false;
    };
  }, [paycheckId]);

  /**
   * The earnings as edited. A percent-of-gross deduction (a 5% 401(k)) follows the new gross pay,
   * as it does on Pay Runs; an amount typed over it stays. It used to keep the amount worked out
   * on the old gross, so raising the pay left the 401(k) short.
   */
  function changeEarnings(next: EarnRow[]) {
    const now = grossOf(next);
    // Measured from the last gross above zero: an amount cleared on the way to typing a new one
    // must not leave the deduction stuck at what it was one keystroke before. Without the payroll
    // items (not loaded yet, or not at all) nothing can follow, so the base stays where it was.
    if (now.greaterThan(0) && items.length) {
      const before = percentBase.current ?? grossOf(earnings);
      percentBase.current = now;
      setDeductions((rows) => refreshPercentDeductions(rows, items, before, now));
    }
    setEarnings(next);
  }

  const gross = grossOf(earnings);
  const payChanged = originalKey !== null && payKey(earnings, deductions) !== originalKey;
  const net = recalc ? null : gross.minus(sum(taxes)).minus(deductionsTotal(deductions));

  async function save() {
    if (!loaded) return;
    const problem = deductionRowsProblem(deductions);
    if (problem) {
      toast(problem, 'danger');
      return;
    }
    setSaving(true);
    try {
      const saved = await api.patch<{ liabilityNotice?: string } | null>(`/api/payroll/${loaded.id}`, {
        payDate,
        periodStart: loaded.periodStart ? String(loaded.periodStart).slice(0, 10) : null,
        periodEnd: loaded.periodEnd ? String(loaded.periodEnd).slice(0, 10) : null,
        earnings: earnings.map((e) => ({
          kind: e.kind,
          ...(e.hours && e.rate ? { hours: e.hours, rate: e.rate } : {}),
          // Leave taken always carries its hours (they come off the balance), rate or not.
          ...((e.kind === 'sick' || e.kind === 'vacation') && e.hours && !e.rate ? { hours: e.hours } : {}),
          ...(e.amount ? { amount: e.amount } : {}),
          payrollItemId: e.payrollItemId,
        })),
        deductions: deductionLinesForRequest(deductions),
        ...(recalc
          ? {}
          : {
              taxes: taxes.filter((t) => t.name && t.amount).map((t) => ({ kind: 'tax', ...t })),
              employerTaxes: employer.filter((t) => t.name && t.amount).map((t) => ({ kind: 'employer_contribution', ...t })),
            }),
      });
      toast('Paycheck updated.', 'success');
      onSaved();
      if (saved?.liabilityNotice) setLiabilityNotice(saved.liabilityNotice);
      onClose();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not update the paycheck.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  const rowEditor = (rows: SimpleRow[], set: (r: SimpleRow[]) => void, label: string, disabled = false) => (
    <div>
      <div className="flex items-center justify-between mb-1">
        <Label>{label}</Label>
        {!disabled && (
          <button type="button" className="text-xs text-electric hover:underline" onClick={() => set([...rows, { name: '', amount: '', payrollItemId: null }])}>
            + Add line
          </button>
        )}
      </div>
      {rows.map((r, i) => (
        <div key={i} className="flex gap-2 mb-2">
          <Input aria-label={`${label} name`} value={r.name} disabled={disabled} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} className="flex-1" />
          <Input aria-label={`${label} amount`} inputMode="decimal" value={r.amount} disabled={disabled} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} className="w-28 text-right" />
        </div>
      ))}
      {rows.length === 0 && <p className="text-xs text-navy/40 italic">None.</p>}
    </div>
  );

  return (
    <>
      <Modal
        open={!!paycheckId}
        onClose={onClose}
        title={`Edit paycheck — ${employeeName}`}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={save} loading={saving} disabled={!loaded}>
              Save changes
            </Button>
          </>
        }
      >
      {!loaded ? (
        <p className="text-sm text-navy/50">Loading…</p>
      ) : (
        <div className="space-y-4">
          <p className="text-xs text-navy/60">
            Saving replaces this paycheck&apos;s accounting entry with a corrected one. Paychecks that were cleared in a
            finished bank reconciliation, or that fall in a closed period, cannot be changed.
          </p>
          <div className="max-w-xs">
            <Label htmlFor="epc-date">Pay date</Label>
            <Input id="epc-date" type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} />
          </div>
          <div>
            <Label>Earnings</Label>
            {earnings.map((e, i) => (
              <div key={i} className="grid grid-cols-5 gap-2 mb-2">
                <Select aria-label="Earning type" value={e.kind} onChange={(ev) => setEarnings(earnings.map((x, j) => (j === i ? { ...x, kind: ev.target.value as EarningKind } : x)))}>
                  {KIND_OPTIONS.map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
                </Select>
                {/* The earning payroll item decides which expense account the wages post to. */}
                <Select
                  aria-label="Wage item"
                  title="Payroll item: the wages post to its expense account"
                  value={e.payrollItemId ?? ''}
                  onChange={(ev) => setEarnings(earnings.map((x, j) => (j === i ? { ...x, payrollItemId: ev.target.value || null } : x)))}
                >
                  <option value="">Default account</option>
                  {items
                    .filter((it) => it.kind === 'earning' && (it.isActive !== false || it.id === e.payrollItemId))
                    .map((it) => (
                      <option key={it.id} value={it.id}>{it.name}</option>
                    ))}
                  {/* The list did not load: keep the item the line already has. */}
                  {e.payrollItemId && !items.some((it) => it.id === e.payrollItemId) && (
                    <option value={e.payrollItemId}>Item on this paycheck</option>
                  )}
                </Select>
                <Input aria-label="Hours" placeholder="Hours" inputMode="decimal" value={e.hours} onChange={(ev) => changeEarnings(earnings.map((x, j) => (j === i ? { ...x, hours: ev.target.value, amount: '' } : x)))} />
                <Input aria-label="Rate" placeholder="Rate" inputMode="decimal" value={e.rate} onChange={(ev) => changeEarnings(earnings.map((x, j) => (j === i ? { ...x, rate: ev.target.value, amount: '' } : x)))} />
                <Input aria-label="Amount" placeholder="Amount" inputMode="decimal" value={e.amount} onChange={(ev) => changeEarnings(earnings.map((x, j) => (j === i ? { ...x, amount: ev.target.value } : x)))} />
              </div>
            ))}
            <button type="button" className="text-xs text-electric hover:underline" onClick={() => changeEarnings([...earnings, { kind: 'regular', hours: '', rate: '', amount: '', payrollItemId: null }])}>
              + Add earning
            </button>
            {earnings.some((e) => e.kind === 'sick' || e.kind === 'vacation') && (
              <p className="text-[11px] text-navy/50 mt-1">
                {LEAVE_LINE_LABELS.sick} and {LEAVE_LINE_LABELS.vacation} need the hours taken: they come off the employee&apos;s balance.
              </p>
            )}
          </div>
          <PaycheckDeductions rows={deductions} onChange={setDeductions} items={items} gross={gross} who={employeeName} />
          <p className="text-[11px] text-navy/40">
            A deduction comes out before tax only when it uses a payroll item set up that way (401(k), health and
            other Section 125 items). Custom lines and garnishments come out after tax.
          </p>
          <label className="flex items-start gap-2 text-sm text-navy">
            <input type="checkbox" className="mt-1" checked={recalc} onChange={(e) => setRecalc(e.target.checked)} />
            <span>
              Recalculate the taxes for the new amounts (uses the employee&apos;s W-4 and year-to-date pay). Left
              unticked, the taxes stay exactly as they are on the check.
            </span>
          </label>
          {!recalc && payChanged && (
            <p role="status" className="text-sm text-amber-700">
              You changed the pay or the deductions, and the taxes below are still the ones on the original check.
              Tick &quot;Recalculate the taxes&quot; to work them out again, or change them by hand.
            </p>
          )}
          {!recalc && (
            <div className="grid gap-4 sm:grid-cols-2">
              {rowEditor(taxes, setTaxes, 'Taxes withheld')}
              {rowEditor(employer, setEmployer, 'Employer taxes')}
            </div>
          )}
          <p className="text-sm text-navy">
            Gross {formatCurrency(gross.toFixed(2))}
            {net !== null && <> · Net pay {formatCurrency(net.toFixed(2))}</>}
            {net === null && <> · Net pay is worked out again when you save</>}
          </p>
        </div>
      )}
      </Modal>

      <Modal
        open={!!liabilityNotice}
        onClose={() => setLiabilityNotice(null)}
        title="Payroll Liabilities Notice"
        confirmChanges={false}
        showReturnLink={false}
        footer={
          <Button autoFocus onClick={() => setLiabilityNotice(null)}>
            OK
          </Button>
        }
      >
        <p className="text-sm text-navy/70 whitespace-pre-line">{liabilityNotice}</p>
      </Modal>
    </>
  );
}
