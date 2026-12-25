'use client';

/**
 * Reusable Saved Split Template Picker & Manager (Pillar 4) — components/SplitTemplatePicker.tsx
 *
 * Allows users to:
 *  - Browse saved percentage or fixed-amount split templates (`GET /api/split-templates`)
 *  - Preview penny-exact line allocations for a target total amount
 *  - Apply a template in 1 click (`onApply(computedLines, template)`)
 *  - Create, edit, and delete split templates inline (`POST/PATCH/DELETE /api/split-templates`)
 *
 * Designed to plug cleanly into Account Registers, Bank Review, Write Checks, and Deposits.
 */
import * as React from 'react';
import { Check, Layers, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Badge, Button, Input, Label, Modal, Select, Spinner, toast, toastError } from '@/components/ui';
import { api } from '@/lib/client';
import { Money, formatCurrency, toAmountString } from '@/lib/money';
import type { SplitTemplateDTO, SplitTemplateLine, SplitTemplateMode } from '@/lib/types/uxSuite';

export interface SplitPickerAccount {
  id: string;
  code: string;
  name: string;
  type?: string;
  isActive?: boolean;
}

export interface SplitPickerClass {
  id: string;
  name: string;
  isActive?: boolean;
}

export interface ComputedSplitLine {
  accountId: string;
  classId: string | null;
  amount: string;
  memo: string | null;
  percent: number | null;
}

/**
 * Client-safe pure penny-exact allocation helper mirroring `applySplitTemplate` in
 * `lib/services/splitTemplates.ts` — puts the exact penny remainder onto the final line
 * so percent splits always sum 100.00% to `totalAmount`.
 */
export function computeSplitAllocation(
  template: Pick<SplitTemplateDTO, 'mode' | 'lines'>,
  totalAmount: string | number,
): ComputedSplitLine[] {
  if (!template.lines.length) return [];
  let totalDec;
  try {
    totalDec = Money.round2(totalAmount || 0);
  } catch {
    totalDec = Money.zero();
  }
  const isNeg = totalDec.isNegative();
  const absTotal = totalDec.abs();

  if (template.mode === 'percent') {
    let running = Money.zero();
    const lastIdx = template.lines.length - 1;
    return template.lines.map((line, i) => {
      let lineAbs;
      const remaining = absTotal.minus(running);
      if (i < lastIdx) {
        const rounded = Money.round2(absTotal.times(Money.of(line.percent ?? 0)).dividedBy(100));
        lineAbs = rounded.greaterThan(remaining) ? remaining : rounded;
        running = running.plus(lineAbs);
      } else {
        lineAbs = remaining;
      }
      const signed = isNeg && !lineAbs.isZero() ? lineAbs.negated() : lineAbs;
      return {
        accountId: line.accountId,
        classId: line.classId ?? null,
        amount: toAmountString(signed),
        memo: line.memo?.trim() || null,
        percent: line.percent ?? null,
      };
    });
  }

  return template.lines.map((line) => {
    let amt;
    try {
      amt = Money.round2(line.amount ?? 0).abs();
    } catch {
      amt = Money.zero();
    }
    const signed = isNeg && !amt.isZero() ? amt.negated() : amt;
    return {
      accountId: line.accountId,
      classId: line.classId ?? null,
      amount: toAmountString(signed),
      memo: line.memo?.trim() || null,
      percent: null,
    };
  });
}

interface DraftLine {
  accountId: string;
  classId: string;
  percent: string;
  amount: string;
  memo: string;
}

function emptyDraftLine(): DraftLine {
  return { accountId: '', classId: '', percent: '', amount: '', memo: '' };
}

export interface SplitTemplatePickerProps {
  /** Total amount to allocate (user can adjust inside the modal when not fixed). */
  totalAmount?: string | number;
  accounts: SplitPickerAccount[];
  classes?: SplitPickerClass[];
  /** Called with penny-exact allocated lines when the user applies a template. */
  onApply: (lines: ComputedSplitLine[], template: SplitTemplateDTO) => void;
  /** Controlled open state; omit to render a built-in trigger button. */
  open?: boolean;
  onClose?: () => void;
  triggerLabel?: string;
  triggerVariant?: 'primary' | 'secondary' | 'ghost';
  triggerSize?: 'sm' | 'md';
  /** Optional description displayed at the top of the modal. */
  subtitle?: string;
}

export function SplitTemplatePicker({
  totalAmount,
  accounts,
  classes = [],
  onApply,
  open: controlledOpen,
  onClose,
  triggerLabel = 'Split Template',
  triggerVariant = 'secondary',
  triggerSize = 'sm',
  subtitle,
}: SplitTemplatePickerProps) {
  const isControlled = controlledOpen !== undefined;
  const [internalOpen, setInternalOpen] = React.useState(false);
  const open = isControlled ? controlledOpen : internalOpen;

  const closeModal = React.useCallback(() => {
    if (isControlled) onClose?.();
    else setInternalOpen(false);
  }, [isControlled, onClose]);

  const [templates, setTemplates] = React.useState<SplitTemplateDTO[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [amountInput, setAmountInput] = React.useState(
    totalAmount !== undefined && totalAmount !== '' ? String(totalAmount) : '100.00',
  );

  // Create / edit view state
  const [editing, setEditing] = React.useState<SplitTemplateDTO | 'new' | null>(null);
  const [name, setName] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [mode, setMode] = React.useState<SplitTemplateMode>('percent');
  const [draftLines, setDraftLines] = React.useState<DraftLine[]>([
    { ...emptyDraftLine(), percent: '50' },
    { ...emptyDraftLine(), percent: '50' },
  ]);
  const [saving, setSaving] = React.useState(false);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (totalAmount !== undefined && totalAmount !== '') {
      setAmountInput(String(totalAmount));
    }
  }, [totalAmount]);

  const loadTemplates = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<{ templates: SplitTemplateDTO[] }>('/api/split-templates').catch(() => null);
      setTemplates(res?.templates ?? []);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (open) {
      setEditing(null);
      void loadTemplates();
    }
  }, [open, loadTemplates]);

  const activeAccounts = React.useMemo(
    () =>
      accounts
        .filter((a) => a.isActive !== false)
        .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }) || a.name.localeCompare(b.name)),
    [accounts],
  );
  const accountLabelById = React.useMemo(
    () => new Map(accounts.map((a) => [a.id, a.code ? `${a.code} · ${a.name}` : a.name])),
    [accounts],
  );
  const activeClasses = React.useMemo(() => classes.filter((c) => c.isActive !== false), [classes]);

  function startNew() {
    setEditing('new');
    setName('');
    setDescription('');
    setMode('percent');
    setDraftLines([
      { ...emptyDraftLine(), percent: '50' },
      { ...emptyDraftLine(), percent: '50' },
    ]);
  }

  function startEdit(tpl: SplitTemplateDTO) {
    setEditing(tpl);
    setName(tpl.name);
    setDescription(tpl.description ?? '');
    setMode(tpl.mode);
    setDraftLines(
      tpl.lines.map((l) => ({
        accountId: l.accountId,
        classId: l.classId ?? '',
        percent: l.percent != null ? String(l.percent) : '',
        amount: l.amount != null ? String(l.amount) : '',
        memo: l.memo ?? '',
      })),
    );
  }

  const pctTotal = React.useMemo(() => {
    if (mode !== 'percent') return Money.zero();
    let sum = Money.zero();
    for (const l of draftLines) {
      const n = Number(l.percent);
      if (Number.isFinite(n) && n > 0) sum = sum.plus(Money.of(n));
    }
    return sum;
  }, [draftLines, mode]);

  const fixedTotal = React.useMemo(() => {
    if (mode !== 'fixed') return Money.zero();
    let sum = Money.zero();
    for (const l of draftLines) {
      try {
        const n = Money.round2(l.amount || 0);
        if (n.greaterThan(0)) sum = sum.plus(n);
      } catch {
        /* ignore invalid intermediate typing */
      }
    }
    return sum;
  }, [draftLines, mode]);

  async function saveTemplate(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) {
      toast('Enter a template name.', 'danger');
      return;
    }
    const payloadLines: SplitTemplateLine[] = draftLines.map((l) => ({
      accountId: l.accountId,
      classId: l.classId || null,
      percent: mode === 'percent' ? Number(l.percent) : null,
      amount: mode === 'fixed' ? l.amount.trim() : null,
      memo: l.memo.trim() || null,
    }));

    setSaving(true);
    try {
      if (editing === 'new') {
        await api.post('/api/split-templates', {
          name: name.trim(),
          description: description.trim() || null,
          mode,
          lines: payloadLines,
        });
        toast('Split template saved.', 'success');
      } else if (editing) {
        await api.patch(`/api/split-templates/${editing.id}`, {
          name: name.trim(),
          description: description.trim() || null,
          mode,
          lines: payloadLines,
        });
        toast('Split template updated.', 'success');
      }
      setEditing(null);
      await loadTemplates();
    } catch (err) {
      toastError(err, 'Could not save split template.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(tpl: SplitTemplateDTO) {
    setDeletingId(tpl.id);
    try {
      await api.del(`/api/split-templates/${tpl.id}`);
      toast(`Removed template "${tpl.name}".`, 'success');
      await loadTemplates();
    } catch (err) {
      toastError(err, 'Could not delete split template.');
    } finally {
      setDeletingId(null);
    }
  }

  function handleApply(tpl: SplitTemplateDTO) {
    const computed = computeSplitAllocation(tpl, amountInput || '0');
    onApply(computed, tpl);
    closeModal();
  }

  return (
    <>
      {!isControlled && (
        <Button
          type="button"
          variant={triggerVariant}
          size={triggerSize}
          onClick={() => setInternalOpen(true)}
          title="Apply or manage saved split allocation templates"
        >
          <Layers className="h-4 w-4" aria-hidden="true" />
          {triggerLabel}
        </Button>
      )}

      <Modal
        open={open}
        onClose={closeModal}
        title={editing === 'new' ? 'New Split Template' : editing ? `Edit "${editing.name}"` : 'Saved Split Templates'}
        size="lg"
        confirmChanges={false}
        showReturnLink={false}
        footer={
          editing ? (
            <>
              <Button variant="secondary" type="button" onClick={() => setEditing(null)} disabled={saving}>
                Back
              </Button>
              <Button type="submit" form="split-template-form" loading={saving}>
                <Check className="h-4 w-4" /> Save template
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" type="button" onClick={closeModal}>
                Close
              </Button>
              <Button type="button" onClick={startNew}>
                <Plus className="h-4 w-4" /> New template
              </Button>
            </>
          )
        }
      >
        {editing ? (
          <form id="split-template-form" onSubmit={saveTemplate} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label htmlFor="st-name">Template name</Label>
                <Input
                  id="st-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Shared Office Utilities 60/40"
                  required
                  autoFocus
                />
              </div>
              <div>
                <Label htmlFor="st-mode">Allocation mode</Label>
                <Select
                  id="st-mode"
                  value={mode}
                  onChange={(e) => setMode(e.target.value as SplitTemplateMode)}
                >
                  <option value="percent">Percentage (sums to 100%)</option>
                  <option value="fixed">Fixed amounts ($)</option>
                </Select>
              </div>
            </div>

            <div>
              <Label htmlFor="st-desc">Description (optional)</Label>
              <Input
                id="st-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="When should this split be used?"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wide text-navy/60">Split lines</span>
                <span
                  className={`text-xs font-semibold tabular-nums ${
                    mode === 'percent'
                      ? pctTotal.equals(100)
                        ? 'text-emerald'
                        : 'text-amber-600'
                      : 'text-navy/70'
                  }`}
                >
                  {mode === 'percent'
                    ? `Total: ${pctTotal.toString()}%${pctTotal.equals(100) ? ' ✓' : ` (${Money.of(100).minus(pctTotal).toString()}% remaining)`}`
                    : `Fixed total: ${formatCurrency(toAmountString(fixedTotal))}`}
                </span>
              </div>

              <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                {draftLines.map((line, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center rounded-lg border border-slate-200 bg-slate-50/70 p-2">
                    <div className={activeClasses.length > 0 ? 'col-span-4' : 'col-span-5'}>
                      <Select
                        aria-label={`Line ${idx + 1} account`}
                        value={line.accountId}
                        onChange={(e) =>
                          setDraftLines((prev) =>
                            prev.map((row, i) => (i === idx ? { ...row, accountId: e.target.value } : row)),
                          )
                        }
                        required
                        className="text-xs py-1.5"
                      >
                        <option value="">Select account…</option>
                        {activeAccounts.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.code ? `${a.code} · ${a.name}` : a.name}
                          </option>
                        ))}
                      </Select>
                    </div>
                    {activeClasses.length > 0 && (
                      <div className="col-span-2">
                        <Select
                          aria-label={`Line ${idx + 1} class`}
                          value={line.classId}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, classId: e.target.value } : row)),
                            )
                          }
                          className="text-xs py-1.5"
                        >
                          <option value="">No class</option>
                          {activeClasses.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}
                    <div className="col-span-2">
                      {mode === 'percent' ? (
                        <Input
                          aria-label={`Line ${idx + 1} percent`}
                          type="number"
                          step="0.01"
                          min="0.01"
                          max="100"
                          placeholder="%"
                          value={line.percent}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, percent: e.target.value } : row)),
                            )
                          }
                          required
                          className="text-xs py-1.5 text-right tabular-nums"
                        />
                      ) : (
                        <Input
                          aria-label={`Line ${idx + 1} amount`}
                          inputMode="decimal"
                          placeholder="0.00"
                          value={line.amount}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, amount: e.target.value } : row)),
                            )
                          }
                          required
                          className="text-xs py-1.5 text-right tabular-nums"
                        />
                      )}
                    </div>
                    <div className={activeClasses.length > 0 ? 'col-span-3' : 'col-span-4'}>
                      <Input
                        aria-label={`Line ${idx + 1} memo`}
                        placeholder="Line memo (optional)"
                        value={line.memo}
                        onChange={(e) =>
                          setDraftLines((prev) =>
                            prev.map((row, i) => (i === idx ? { ...row, memo: e.target.value } : row)),
                          )
                        }
                        className="text-xs py-1.5"
                      />
                    </div>
                    <div className="col-span-1 flex justify-end">
                      <button
                        type="button"
                        disabled={draftLines.length <= 2}
                        onClick={() => setDraftLines((prev) => prev.filter((_, i) => i !== idx))}
                        aria-label={`Remove line ${idx + 1}`}
                        className="rounded p-1 text-navy/40 hover:bg-red-50 hover:text-red-600 disabled:opacity-30"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setDraftLines((prev) => [...prev, emptyDraftLine()])}
              >
                <Plus className="h-3.5 w-3.5" /> Add split line
              </Button>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            {subtitle && <p className="text-xs text-navy/60">{subtitle}</p>}

            <div className="flex flex-wrap items-end gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
              <div className="w-44">
                <Label htmlFor="st-preview-amt">Total amount to split</Label>
                <Input
                  id="st-preview-amt"
                  inputMode="decimal"
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  placeholder="100.00"
                  className="tabular-nums"
                />
              </div>
              <p className="text-xs text-navy/55 pb-2">
                Percentage splits allocate penny-exact amounts with any rounding cent placed on the final line.
              </p>
            </div>

            {loading ? (
              <div className="flex justify-center py-8">
                <Spinner className="text-electric" />
              </div>
            ) : templates.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 p-8 text-center">
                <Layers className="mx-auto mb-2 h-8 w-8 text-navy/25" aria-hidden="true" />
                <p className="text-sm font-semibold text-navy">No split templates yet</p>
                <p className="mt-1 text-xs text-navy/55">
                  Save common allocations (like 60/40 shared utilities or payroll department splits) for 1-click reuse.
                </p>
                <Button type="button" size="sm" className="mt-3" onClick={startNew}>
                  <Plus className="h-3.5 w-3.5" /> Create first template
                </Button>
              </div>
            ) : (
              <div className="space-y-2.5 max-h-[45vh] overflow-y-auto pr-1">
                {templates.map((tpl) => {
                  const preview = computeSplitAllocation(tpl, amountInput || '0');
                  return (
                    <div
                      key={tpl.id}
                      className="rounded-xl border border-slate-200 bg-white p-3.5 hover:border-electric/40 transition-colors"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-sm text-navy truncate">{tpl.name}</span>
                            <Badge tone="neutral">{tpl.mode === 'percent' ? '% Split' : 'Fixed $'}</Badge>
                          </div>
                          {tpl.description && <p className="text-xs text-navy/55 mt-0.5">{tpl.description}</p>}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <Button type="button" size="sm" onClick={() => handleApply(tpl)}>
                            Apply
                          </Button>
                          <button
                            type="button"
                            onClick={() => startEdit(tpl)}
                            title="Edit template"
                            aria-label={`Edit ${tpl.name}`}
                            className="rounded p-1.5 text-navy/45 hover:bg-slate-100 hover:text-navy"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={deletingId === tpl.id}
                            onClick={() => void handleDelete(tpl)}
                            title="Delete template"
                            aria-label={`Delete ${tpl.name}`}
                            className="rounded p-1.5 text-navy/45 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="mt-2.5 divide-y divide-slate-100 rounded-lg border border-slate-100 bg-slate-50/70 text-xs">
                        {preview.map((pl, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                            <span className="truncate text-navy/80">
                              {accountLabelById.get(pl.accountId) ?? pl.accountId}
                              {pl.memo ? <span className="text-navy/45"> · {pl.memo}</span> : null}
                            </span>
                            <span className="shrink-0 tabular-nums font-medium text-navy">
                              {pl.percent != null ? (
                                <span className="text-navy/45 mr-2">{pl.percent}%</span>
                              ) : null}
                              {formatCurrency(pl.amount)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}

export default SplitTemplatePicker;
