'use client';

/**
 * Deduction lines of one paycheck (Pay Runs, Edit Paycheck): each line picks a payroll item, which
 * is what makes a deduction come out before tax and go to its own liability account, or is a
 * custom line that comes out after tax. Rules in lib/paycheckDeductions.ts.
 */
import type Decimal from 'decimal.js';
import { MinusCircle } from 'lucide-react';
import { AmountInput, Badge, Input, Label, Select } from '@/components/ui';
import {
  applyDeductionItem,
  deductionChoices,
  deductionTreatment,
  emptyDeductionRow,
  type DeductionItem,
  type DeductionRow,
} from '@/lib/paycheckDeductions';

export function PaycheckDeductions({
  rows,
  onChange,
  items,
  gross,
  label = 'Deductions',
  who,
  disabled = false,
}: {
  rows: DeductionRow[];
  onChange: (rows: DeductionRow[]) => void;
  /** The company's payroll items (any kinds; the deduction and garnishment ones are offered). */
  items: DeductionItem[];
  /** The check's gross pay, for an item that is a percent of it. */
  gross?: Decimal | null;
  label?: string;
  /** Whose paycheck, for the fields' accessible names ("Deduction amount, Ana Ruiz"). */
  who?: string;
  disabled?: boolean;
}) {
  const choices = deductionChoices(items);
  const suffix = who ? `, ${who}` : '';
  const set = (i: number, next: DeductionRow) => onChange(rows.map((r, j) => (j === i ? next : r)));

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <Label>{label}</Label>
        {!disabled && (
          <button type="button" className="text-xs text-electric hover:underline" onClick={() => onChange([...rows, emptyDeductionRow()])}>
            + Add deduction
          </button>
        )}
      </div>
      {rows.length === 0 && <p className="text-xs text-navy/40 italic">None.</p>}
      {rows.map((r, i) => {
        const item = r.payrollItemId ? items.find((x) => x.id === r.payrollItemId) ?? null : null;
        // A line loaded with an item that is inactive now still shows (and keeps) that item.
        const options = item && !choices.some((c) => c.id === item.id) ? [...choices, item] : choices;
        const treatment = deductionTreatment(item);
        // The line has a payroll item that is not in the list (the list did not load, or the item
        // is gone). It is still that item's deduction: saying "Custom (after tax)" would be wrong,
        // and so would guessing how it is taxed.
        const unknownItem = Boolean(r.payrollItemId) && !item;
        return (
          <div key={i} className="flex gap-2 mb-2 items-center">
            <Select
              aria-label={`Deduction item${suffix}`}
              className="w-52"
              value={r.payrollItemId ?? ''}
              disabled={disabled}
              title="The payroll item decides whether the deduction comes out before or after tax, and its liability account"
              onChange={(e) => set(i, applyDeductionItem(r, items.find((x) => x.id === e.target.value) ?? null, gross))}
            >
              <option value="">Custom (after tax)…</option>
              {unknownItem && <option value={r.payrollItemId ?? ''}>{r.name.trim() || 'Payroll item'} (payroll item)</option>}
              {options.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({deductionTreatment(c)})
                </option>
              ))}
            </Select>
            <Input
              aria-label={`Deduction name${suffix}`}
              placeholder="Description"
              className="flex-1"
              value={r.name}
              disabled={disabled}
              onChange={(e) => set(i, { ...r, name: e.target.value })}
            />
            <AmountInput
              aria-label={`Deduction amount${suffix}`}
              placeholder="0.00"
              className="w-28 text-right"
              value={r.amount}
              disabled={disabled}
              onChange={(e) => set(i, { ...r, amount: e.target.value })}
            />
            {unknownItem ? (
              <Badge tone="warning">set by its item</Badge>
            ) : (
              <Badge tone={treatment === 'before tax' ? 'info' : treatment === 'after tax' ? 'neutral' : 'warning'}>{treatment}</Badge>
            )}
            {!disabled && (
              <button
                type="button"
                aria-label={`Remove deduction${suffix}`}
                title="Remove this deduction"
                className="text-red-400 hover:text-red-600 px-1 transition-colors"
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                <MinusCircle className="h-4 w-4" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
