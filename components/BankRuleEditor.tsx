'use client';

/**
 * The bank rule editor, shared by the Bank rules page (New rule / Edit / Test) and the bank review
 * screen ("Create rule" on a bank line).
 *
 *  - Rule / Draft and the helpers between them (emptyDraft, draftFromRule, draftToBody).
 *  - BankRuleDialog: the editor as a dialog that tests and saves by itself
 *    (POST /api/bank-rules/test, POST /api/bank-rules, PUT /api/bank-rules/:id).
 *
 * Conditions: up to five text conditions joined by all / any (contains / doesn't contain / starts
 * with / ends with / is exactly / pattern), plus money in / out, amount and bank account, which
 * always have to fit. Actions: an account or a split by %, class, payee, memo. Mode: suggest for
 * review, or add automatically.
 */

import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlaskConical, Plus, Trash2 } from 'lucide-react';
import { Badge, Button, Input, Label, Modal, Select, Table, Td, Th, Tr, toast } from '@/components/ui';
import { AccountSelect } from '@/components/AccountSelect';
import type { TypeaheadChoice } from '@/lib/typeahead';
import { api, ApiError } from '@/lib/client';
import { usePreferences } from '@/lib/usePreferences';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/dates';
import { MAX_RULE_CONDITIONS } from '@/lib/bankRules/core';

// ---------------------------------------------------------------------------
// Types and the draft the editor works on
// ---------------------------------------------------------------------------

export interface Account { id: string; code: string; name: string; type: string; isActive?: boolean }
export interface ClassRow { id: string; name: string; isActive?: boolean }
export interface BankAccount { id: string; bankName: string; accountNumber: string; glAccountName?: string }

export interface Split { accountId: string; classId?: string | null; percent: string }

export type Operator = 'contains' | 'not_contains' | 'starts_with' | 'ends_with' | 'equals' | 'pattern';
export type Field = 'description' | 'payee' | 'any' | 'amount';

/** One text condition as the editor holds it (the first one may be a legacy "amount" condition). */
export interface Condition { field: Field; operator: Operator; value: string }

export interface Rule {
  id: string;
  name: string;
  matchField: Field;
  matchOperator: Operator;
  matchValue: string;
  moreConditions: Condition[] | null;
  conditionJoin: 'all' | 'any';
  bankAccountId: string | null;
  direction: 'any' | 'in' | 'out';
  amountMin: string | null;
  amountMax: string | null;
  setAccountId: string | null;
  setClassId: string | null;
  setPayee: string | null;
  setMemo: string | null;
  splits: Split[] | null;
  mode: 'suggest' | 'auto';
  enabled: boolean;
  learned: boolean;
  priority: number;
  appliedCount: number;
  lastAppliedAt: string | null;
  updatedAt: string;
}

export interface TestHit {
  bankTransactionId: string;
  date: string;
  description: string | null;
  payee: string | null;
  amount: string;
  status: 'to_review' | 'added' | 'excluded';
  shadowedBy: { id: string; name: string } | null;
}

export type AmountKind = 'any' | 'equals' | 'between';

export interface Draft {
  id: string | null;
  updatedAt: string | null;
  name: string;
  /** Every text condition, the first one included. Always at least one row (it may be empty). */
  conditions: Condition[];
  conditionJoin: Rule['conditionJoin'];
  direction: Rule['direction'];
  amountKind: AmountKind;
  amountMin: string;
  amountMax: string;
  bankAccountId: string;
  useSplit: boolean;
  setAccountId: string;
  setClassId: string;
  setPayee: string;
  setMemo: string;
  splits: Split[];
  mode: Rule['mode'];
  enabled: boolean;
}

export const FIELD_LABEL: Record<Rule['matchField'], string> = {
  description: 'Bank description',
  payee: 'Payee',
  any: 'Description or payee',
  amount: 'Amount',
};
export const OPERATOR_LABEL: Record<Operator, string> = {
  contains: 'contains',
  not_contains: 'doesn’t contain',
  starts_with: 'starts with',
  ends_with: 'ends with',
  equals: 'is exactly',
  pattern: 'matches pattern',
};
export const OPERATORS = Object.keys(OPERATOR_LABEL) as Operator[];

export const emptyCondition = (): Condition => ({ field: 'any', operator: 'contains', value: '' });

/** A rule's text conditions in order: the first one, then the further ones. */
export function conditionsOf(r: Pick<Rule, 'matchField' | 'matchOperator' | 'matchValue' | 'moreConditions'>): Condition[] {
  const out: Condition[] = [];
  if (r.matchValue) out.push({ field: r.matchField, operator: r.matchOperator, value: r.matchValue });
  for (const c of r.moreConditions ?? []) out.push({ field: c.field, operator: c.operator, value: c.value });
  return out;
}

export function emptyDraft(): Draft {
  return {
    id: null,
    updatedAt: null,
    name: '',
    conditions: [emptyCondition()],
    conditionJoin: 'all',
    direction: 'any',
    amountKind: 'any',
    amountMin: '',
    amountMax: '',
    bankAccountId: '',
    useSplit: false,
    setAccountId: '',
    setClassId: '',
    setPayee: '',
    setMemo: '',
    splits: [
      { accountId: '', classId: '', percent: '50' },
      { accountId: '', classId: '', percent: '50' },
    ],
    mode: 'suggest',
    enabled: true,
  };
}

export function draftFromRule(r: Rule): Draft {
  const amountKind: AmountKind =
    !r.amountMin && !r.amountMax ? 'any' : r.amountMin && r.amountMin === r.amountMax ? 'equals' : 'between';
  const hasSplit = !!r.splits && r.splits.length > 0;
  const conditions = conditionsOf(r);
  return {
    id: r.id,
    updatedAt: r.updatedAt,
    name: r.name,
    conditions: conditions.length > 0 ? conditions : [emptyCondition()],
    conditionJoin: r.conditionJoin === 'any' ? 'any' : 'all',
    direction: r.direction,
    amountKind,
    amountMin: r.amountMin ?? '',
    amountMax: r.amountMax ?? '',
    bankAccountId: r.bankAccountId ?? '',
    useSplit: hasSplit,
    setAccountId: r.setAccountId ?? '',
    setClassId: r.setClassId ?? '',
    setPayee: r.setPayee ?? '',
    setMemo: r.setMemo ?? '',
    splits: hasSplit
      ? r.splits!.map((s) => ({ accountId: s.accountId, classId: s.classId ?? '', percent: String(s.percent) }))
      : emptyDraft().splits,
    mode: r.mode,
    enabled: r.enabled,
  };
}

export function draftToBody(d: Draft) {
  // Rows left empty are dropped, so the first filled row is the rule's first condition.
  const [first, ...more] = d.conditions.filter((c) => c.value.trim() !== '');
  return {
    name: d.name,
    matchField: first?.field ?? 'any',
    matchOperator: first?.operator ?? 'contains',
    matchValue: first?.value ?? '',
    moreConditions: more.length > 0 ? more : null,
    conditionJoin: more.length > 0 ? d.conditionJoin : 'all',
    direction: d.direction,
    amountMin: d.amountKind === 'any' ? null : d.amountMin || null,
    amountMax: d.amountKind === 'any' ? null : d.amountKind === 'equals' ? d.amountMin || null : d.amountMax || null,
    bankAccountId: d.bankAccountId || null,
    setAccountId: d.useSplit ? null : d.setAccountId || null,
    setClassId: d.useSplit ? null : d.setClassId || null,
    setPayee: d.setPayee || null,
    setMemo: d.setMemo || null,
    splits: d.useSplit
      ? d.splits.map((s) => ({ accountId: s.accountId, classId: s.classId || null, percent: s.percent }))
      : null,
    mode: d.mode,
    enabled: d.enabled,
  };
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

function RuleEditor({
  draft,
  setDraft,
  accounts,
  onAccountCreated,
  classList,
  bankAccounts,
  saving,
  testing,
  testResult,
  onSave,
  onTest,
  onClose,
  hint,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  accounts: Account[];
  onAccountCreated: (a: Account) => void;
  classList: ClassRow[];
  bankAccounts: BankAccount[];
  saving: boolean;
  testing: boolean;
  testResult: { checked: number; hits: TestHit[] } | null;
  onSave: () => void;
  onTest: () => void;
  onClose: () => void;
  /** A short note above the form (the review screen says what to do with the pre-filled text). */
  hint?: React.ReactNode;
}) {
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft({ ...draft, [k]: v });
  // A1: "Use class tracking" off hides the Class pickers (a class already on the rule still shows).
  const classOn = usePreferences().company.classTrackingEnabled;
  const splitTotal = draft.splits.reduce((sum, s) => sum + (Number.isFinite(Number(s.percent)) ? Math.round(Number(s.percent) * 10000) : 0), 0) / 10000;
  const setSplit = (i: number, patch: Partial<Split>) =>
    set('splits', draft.splits.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const setCondition = (i: number, patch: Partial<Condition>) =>
    set('conditions', draft.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  const accountChoices: TypeaheadChoice[] = useMemo(
    () =>
      accounts.map((a) => ({
        id: a.id,
        label: a.code ? `${a.code} — ${a.name}` : a.name,
        terms: [a.code, a.name].filter(Boolean),
      })),
    [accounts],
  );
  const newAccountType = draft.direction === 'in' ? 'income' : 'expense';

  return (
    <Modal
      open
      onClose={onClose}
      title={draft.id ? 'Edit bank rule' : 'New bank rule'}
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="secondary" loading={testing} onClick={onTest}>
            <FlaskConical className="h-4 w-4" /> Test on recent lines
          </Button>
          <Button loading={saving} onClick={onSave}>
            Save rule
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {hint && <p className="rounded-lg border border-electric/20 bg-electric/5 px-3 py-2 text-sm text-navy/80">{hint}</p>}
        <div>
          <Label htmlFor="rule-name" required>
            Rule name
          </Label>
          <Input id="rule-name" value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Fuel" />
        </div>

        <fieldset className="rounded-lg border border-slate-200 p-4">
          <legend className="px-1 text-sm font-bold text-navy">When a bank line…</legend>
          {draft.conditions.length > 1 && (
            <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
              <Label htmlFor="rule-join" className="mb-0">
                It fits when
              </Label>
              <Select
                id="rule-join"
                className="w-auto"
                value={draft.conditionJoin}
                onChange={(e) => set('conditionJoin', e.target.value as Draft['conditionJoin'])}
              >
                <option value="all">all of these are true</option>
                <option value="any">any one of these is true</option>
              </Select>
            </div>
          )}
          <div className="space-y-2" role="group" aria-label="Text conditions">
            {draft.conditions.map((c, i) => {
              const n = i + 1;
              const suffix = i === 0 ? '' : `-${n}`;
              return (
                <div key={i} className="grid gap-3 sm:grid-cols-[1.35fr_1fr_1.25fr_auto] items-end">
                  <div>
                    {i === 0 && <Label htmlFor="rule-field">Look at</Label>}
                    <Select
                      id={`rule-field${suffix}`}
                      aria-label={i === 0 ? undefined : `Condition ${n}: look at`}
                      value={c.field}
                      onChange={(e) => setCondition(i, { field: e.target.value as Field })}
                    >
                      <option value="any">Description or payee</option>
                      <option value="description">Bank description</option>
                      <option value="payee">Payee</option>
                      {c.field === 'amount' && <option value="amount">Amount</option>}
                    </Select>
                  </div>
                  <div>
                    {i === 0 && <Label htmlFor="rule-op">Condition</Label>}
                    <Select
                      id={`rule-op${suffix}`}
                      aria-label={i === 0 ? undefined : `Condition ${n}: how to compare`}
                      value={c.operator}
                      onChange={(e) => setCondition(i, { operator: e.target.value as Operator })}
                    >
                      {OPERATORS.map((op) => (
                        <option key={op} value={op}>
                          {OPERATOR_LABEL[op]}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    {i === 0 && <Label htmlFor="rule-value">Text</Label>}
                    <Input
                      id={`rule-value${suffix}`}
                      aria-label={i === 0 ? undefined : `Condition ${n}: text`}
                      value={c.value}
                      onChange={(e) => setCondition(i, { value: e.target.value })}
                      placeholder={c.operator === 'pattern' ? 'SHELL*OIL' : i === 0 ? 'SHELL OIL' : 'CHEVRON'}
                      aria-describedby="rule-value-help"
                    />
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove condition ${n}`}
                    disabled={draft.conditions.length <= 1}
                    onClick={() => set('conditions', draft.conditions.filter((_, j) => j !== i))}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              );
            })}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <Button
              variant="secondary"
              size="sm"
              disabled={draft.conditions.length >= MAX_RULE_CONDITIONS}
              onClick={() => set('conditions', [...draft.conditions, emptyCondition()])}
            >
              <Plus className="h-4 w-4" /> Add condition
            </Button>
            {draft.conditions.length >= MAX_RULE_CONDITIONS && (
              <span className="text-xs text-navy/50">A rule can have up to {MAX_RULE_CONDITIONS} text conditions.</span>
            )}
          </div>
          <p id="rule-value-help" className="mt-2 text-xs text-navy/50">
            Capital letters do not matter. Store numbers, dates and card digits are ignored. In a pattern, * means
            “anything” and ? means “any one character”.
            {draft.conditions.length > 1 && ' Money, amount and bank account below always have to fit as well.'}
          </p>

          <div className="grid gap-3 sm:grid-cols-3 mt-3">
            <div>
              <Label htmlFor="rule-direction">Money</Label>
              <Select id="rule-direction" value={draft.direction} onChange={(e) => set('direction', e.target.value as Draft['direction'])}>
                <option value="any">In or out</option>
                <option value="out">Money out (spent)</option>
                <option value="in">Money in (received)</option>
              </Select>
            </div>
            <div>
              <Label htmlFor="rule-amount-kind">Amount</Label>
              <Select id="rule-amount-kind" value={draft.amountKind} onChange={(e) => set('amountKind', e.target.value as AmountKind)}>
                <option value="any">Any amount</option>
                <option value="equals">Is exactly</option>
                <option value="between">Is between</option>
              </Select>
            </div>
            <div>
              <Label htmlFor="rule-bank">Bank account</Label>
              <Select id="rule-bank" value={draft.bankAccountId} onChange={(e) => set('bankAccountId', e.target.value)}>
                <option value="">Any bank account</option>
                {bankAccounts.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.bankName}
                    {b.accountNumber ? ` (…${b.accountNumber.slice(-4)})` : ''}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          {draft.amountKind !== 'any' && (
            <div className="grid gap-3 sm:grid-cols-3 mt-3">
              <div>
                <Label htmlFor="rule-amount-min">{draft.amountKind === 'equals' ? 'Amount' : 'From'}</Label>
                <Input id="rule-amount-min" inputMode="decimal" value={draft.amountMin} onChange={(e) => set('amountMin', e.target.value)} placeholder="0.00" />
              </div>
              {draft.amountKind === 'between' && (
                <div>
                  <Label htmlFor="rule-amount-max">To</Label>
                  <Input id="rule-amount-max" inputMode="decimal" value={draft.amountMax} onChange={(e) => set('amountMax', e.target.value)} placeholder="0.00" />
                </div>
              )}
            </div>
          )}
        </fieldset>

        <fieldset className="rounded-lg border border-slate-200 p-4">
          <legend className="px-1 text-sm font-bold text-navy">Then…</legend>
          <label className="inline-flex items-center gap-2 text-sm mb-3">
            <input type="checkbox" className="h-4 w-4 accent-electric" checked={draft.useSplit} onChange={(e) => set('useSplit', e.target.checked)} />
            Split it between several accounts by percentage
          </label>
          {!draft.useSplit ? (
            <div>
              <Label htmlFor="rule-account" required>
                Put it in account
              </Label>
              <AccountSelect
                id="rule-account"
                placeholder="Choose an account…"
                value={draft.setAccountId}
                onChange={(id) => set('setAccountId', id)}
                choices={accountChoices}
                accounts={accounts}
                newAccountType={newAccountType}
                onAccountCreated={(a) => onAccountCreated(a as unknown as Account)}
              />
            </div>
          ) : (
            <div className="space-y-2" role="group" aria-label="Split lines">
              {draft.splits.map((s, i) => (
                <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_110px_auto] items-end">
                  <div>
                    <Label htmlFor={`split-acct-${i}`}>Account {i + 1}</Label>
                    <AccountSelect
                      id={`split-acct-${i}`}
                      placeholder="Choose an account…"
                      value={s.accountId}
                      onChange={(id) => setSplit(i, { accountId: id })}
                      choices={accountChoices}
                      accounts={accounts}
                      newAccountType={newAccountType}
                      onAccountCreated={(a) => onAccountCreated(a as unknown as Account)}
                    />
                  </div>
                  {classOn || s.classId ? (
                    <div>
                      <Label htmlFor={`split-class-${i}`}>Class</Label>
                      <Select id={`split-class-${i}`} value={s.classId ?? ''} onChange={(e) => setSplit(i, { classId: e.target.value })}>
                        <option value="">No class</option>
                        {classList.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </Select>
                    </div>
                  ) : (
                    <div />
                  )}
                  <div>
                    <Label htmlFor={`split-pct-${i}`}>Percent</Label>
                    <Input id={`split-pct-${i}`} inputMode="decimal" value={s.percent} onChange={(e) => setSplit(i, { percent: e.target.value })} />
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove split line ${i + 1}`}
                    disabled={draft.splits.length <= 2}
                    onClick={() => set('splits', draft.splits.filter((_, j) => j !== i))}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ))}
              <div className="flex items-center gap-3">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => set('splits', [...draft.splits, { accountId: '', classId: '', percent: '0' }])}
                >
                  <Plus className="h-4 w-4" /> Add split line
                </Button>
                <span className={`text-sm ${splitTotal === 100 ? 'text-emerald' : 'text-red-600'}`} role="status">
                  Total {splitTotal}% {splitTotal === 100 ? '' : '(must be 100%)'}
                </span>
              </div>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-3 mt-3">
            {!draft.useSplit && (classOn || !!draft.setClassId) && (
              <div>
                <Label htmlFor="rule-class">Class</Label>
                <Select id="rule-class" value={draft.setClassId} onChange={(e) => set('setClassId', e.target.value)}>
                  <option value="">No class</option>
                  {classList.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            <div>
              <Label htmlFor="rule-payee">Payee name</Label>
              <Input id="rule-payee" value={draft.setPayee} onChange={(e) => set('setPayee', e.target.value)} placeholder="e.g. Shell" />
            </div>
            <div>
              <Label htmlFor="rule-memo">Memo</Label>
              <Input id="rule-memo" value={draft.setMemo} onChange={(e) => set('setMemo', e.target.value)} />
            </div>
          </div>
        </fieldset>

        <fieldset className="rounded-lg border border-slate-200 p-4">
          <legend className="px-1 text-sm font-bold text-navy">How</legend>
          <div className="space-y-2 text-sm">
            <label className="flex items-start gap-2">
              <input type="radio" name="rule-mode" className="mt-1 accent-electric" checked={draft.mode === 'suggest'} onChange={() => set('mode', 'suggest')} />
              <span>
                <strong>Suggest</strong> — fill in the account on the review screen; you confirm each line.
              </span>
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" name="rule-mode" className="mt-1 accent-electric" checked={draft.mode === 'auto'} onChange={() => set('mode', 'auto')} />
              <span>
                <strong>Add automatically</strong> — add matching lines to your books without asking (you can still undo
                each one with Unmatch).
              </span>
            </label>
            <label className="flex items-center gap-2 pt-1">
              <input type="checkbox" className="h-4 w-4 accent-electric" checked={draft.enabled} onChange={(e) => set('enabled', e.target.checked)} />
              Rule is on
            </label>
          </div>
        </fieldset>

        {testResult && (
          <section aria-live="polite" className="rounded-lg border border-slate-200 p-4">
            <h3 className="text-sm font-bold text-navy mb-2">
              Test: {testResult.hits.length} of the last {testResult.checked} bank lines match
            </h3>
            {testResult.hits.length === 0 ? (
              <p className="text-sm text-navy/50">Nothing matched. Try fewer words or “contains”.</p>
            ) : (
              <div className="max-h-64 overflow-auto">
                <Table>
                  <thead>
                    <Tr>
                      <Th>Date</Th>
                      <Th>Bank line</Th>
                      <Th numeric>Amount</Th>
                      <Th>Status</Th>
                    </Tr>
                  </thead>
                  <tbody>
                    {testResult.hits.slice(0, 100).map((h) => (
                      <Tr key={h.bankTransactionId}>
                        <Td className="whitespace-nowrap text-sm">{formatDate(h.date)}</Td>
                        <Td className="text-sm">
                          {h.description || h.payee || '—'}
                          {h.shadowedBy && (
                            <div className="text-xs text-yellow-800">Rule “{h.shadowedBy.name}” is checked first and would win.</div>
                          )}
                        </Td>
                        <Td numeric className="text-sm whitespace-nowrap">
                          {formatCurrency(h.amount.replace(/^-/, ''))} {h.amount.startsWith('-') ? 'out' : 'in'}
                        </Td>
                        <Td>
                          <Badge tone={h.status === 'to_review' ? 'warning' : 'neutral'}>
                            {h.status === 'to_review' ? 'To review' : h.status === 'added' ? 'Added' : 'Excluded'}
                          </Badge>
                        </Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </section>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// The editor as a dialog that tests and saves by itself
// ---------------------------------------------------------------------------

/**
 * Open the editor on `initial` (emptyDraft() for a new rule, draftFromRule(rule) to edit one, or a
 * draft pre-filled from a bank line). Saving answers onSaved with the rule and whether it is new.
 */
export function BankRuleDialog({
  initial,
  testOnOpen = false,
  nameFollowsText = false,
  hint,
  accounts,
  classList,
  bankAccounts,
  onSaved,
  onClose,
}: {
  initial: Draft;
  /** Run "Test on recent lines" as soon as the dialog opens (the list's Test button). */
  testOnOpen?: boolean;
  /** The rule name keeps up with the first condition's text until someone types a name of their own. */
  nameFollowsText?: boolean;
  hint?: React.ReactNode;
  accounts: Account[];
  classList: ClassRow[];
  bankAccounts: BankAccount[];
  onSaved: (rule: Rule, created: boolean) => void;
  onClose: () => void;
}) {
  const [draft, setDraftState] = useState<Draft>(initial);
  /**
   * With nameFollowsText, a name that is still the first condition's text changes with it: the
   * review screen fills both in from the bank line, so shortening "AMAZON MKTPL" to "AMAZON" renames
   * the rule too. A name typed by hand no longer matches the text and is left alone.
   */
  const setDraft = (next: Draft) => {
    const text = (d: Draft) => d.conditions[0]?.value ?? '';
    if (nameFollowsText && next.name === draft.name && draft.name === text(draft) && text(next) !== text(draft)) {
      setDraftState({ ...next, name: text(next) });
    } else setDraftState(next);
  };
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ checked: number; hits: TestHit[] } | null>(null);

  const test = useCallback(async (d: Draft) => {
    setTesting(true);
    try {
      const res = await api.post<{ checked: number; hits: TestHit[] }>('/api/bank-rules/test', { ...draftToBody(d), id: d.id });
      setTestResult(res);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not test the rule.', 'danger');
    } finally {
      setTesting(false);
    }
  }, []);

  const tested = useRef(false);
  useEffect(() => {
    if (!testOnOpen || tested.current) return;
    tested.current = true;
    void test(initial);
  }, [testOnOpen, initial, test]);

  async function save() {
    setSaving(true);
    try {
      const body = draftToBody(draft);
      if (draft.id) {
        const rule = await api.put<Rule>(`/api/bank-rules/${draft.id}`, { ...body, expectedUpdatedAt: draft.updatedAt });
        toast('Rule saved.', 'success');
        onSaved(rule, false);
      } else {
        const rule = await api.post<Rule>('/api/bank-rules', body);
        toast('Rule created. It is checked first; move it down if another rule should win.', 'success');
        onSaved(rule, true);
      }
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not save the rule.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  const [addedAccounts, setAddedAccounts] = useState<Account[]>([]);
  const allAccounts = useMemo(() => {
    const extra = addedAccounts.filter((a) => !accounts.some((x) => x.id === a.id));
    return extra.length ? [...accounts, ...extra] : accounts;
  }, [accounts, addedAccounts]);

  return (
    <RuleEditor
      draft={draft}
      setDraft={setDraft}
      accounts={allAccounts}
      onAccountCreated={(a) => setAddedAccounts((prev) => [...prev, a])}
      classList={classList}
      bankAccounts={bankAccounts}
      saving={saving}
      testing={testing}
      testResult={testResult}
      onSave={save}
      onTest={() => test(draft)}
      onClose={onClose}
      hint={hint}
    />
  );
}
