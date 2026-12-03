'use client';
/**
 * Conversion Assistant: "Start fresh" from QuickBooks Desktop on one screen
 * (_vr_tmp/CONVERSION-ASSISTANT-PLAN.md, phase 4). POST /api/conversion does the work
 * (lib/services/conversion).
 *
 *   1. The export checklist: the reports to export from QuickBooks, ticked as each file arrives.
 *   2. One drop zone for every file (any order). Each file shows what it was recognised as, or
 *      what is wrong with it and how to export it again (action "plan").
 *   3. Trial Balance lines the chart has no match for: choose the account. Without a lists file
 *      the chart is the one in the company, so they are known at once (action "opening"). With a
 *      lists file the chart only exists during the conversion: Rehearse comes back with the lines
 *      and that chart to choose from (the error's details.questions), then rehearse again.
 *   4. Rehearse (the whole conversion, then rolled back), then Convert (all of it or none).
 *      Both end with the report card (ReportCardView): Ironbooks against QuickBooks, to the
 *      penny. Convert saves it; Reports > Conversion Report Card opens it again, to sign and print.
 */
import * as React from 'react';
import { CheckCircle2, Circle, FileUp, Loader2 } from 'lucide-react';
import { Badge, Button, Select } from '@/components/ui';
import Link from 'next/link';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { ReportCardView } from './ReportCardView';
import { AfterConversion } from './AfterConversion';
import type { ConversionPlan, ConversionQuestions, ConversionResult } from '@/lib/services/conversion/run';
import type { TbOpeningPreview } from '@/lib/services/conversion/trialBalanceOpening';
import type { ConversionFileKind } from '@/lib/services/conversion/identify';

interface Upload {
  name: string;
  data: string;
}

/** What to export from QuickBooks Desktop to start fresh (menu paths as in identify.ts). */
const CHECKLIST: Array<{ kind: ConversionFileKind; title: string; how: string; required?: boolean }> = [
  {
    kind: 'iif-lists',
    title: 'Your lists (chart of accounts, customers, vendors, items)',
    how: 'File → Utilities → Export → Lists to IIF Files. Tick every list, save one .IIF file.',
  },
  {
    kind: 'trial-balance',
    title: 'Trial Balance as of the day before you start in Ironbooks',
    how: 'Reports → Accountant & Taxes → Trial Balance. Dates: that one day. Accrual basis. Excel or CSV.',
    required: true,
  },
  {
    kind: 'open-invoices',
    title: 'Open Invoices, same date',
    how: 'Reports → Customers & Receivables → Open Invoices, as of the same day. Excel or CSV.',
  },
  {
    kind: 'unpaid-bills',
    title: 'Unpaid Bills, same date',
    how: 'Reports → Vendors & Payables → Unpaid Bills Detail, as of the same day. Excel or CSV.',
  },
];

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    r.onload = () => resolve(String(r.result ?? '').replace(/^data:[^,]*,/, ''));
    r.readAsDataURL(file);
  });
}

const message = (err: unknown) => (err instanceof ApiError || err instanceof Error ? err.message : String(err));

/** The questions a stopped rehearsal sends back (Trial Balance lines with no account), if that is why it stopped. */
function questionsOf(err: unknown): ConversionQuestions | null {
  if (!(err instanceof ApiError)) return null;
  const q = (err.details as { questions?: ConversionQuestions } | null | undefined)?.questions;
  return q && Array.isArray(q.unmatched) && Array.isArray(q.accounts) ? q : null;
}

/** A choice made by account code (from a rehearsal's questions): it belongs to the files it was asked for. */
const byCode = (value: string) => value.startsWith('code:');

export function ConversionAssistant() {
  const [files, setFiles] = React.useState<Upload[]>([]);
  const [plan, setPlan] = React.useState<ConversionPlan | null>(null);
  const [opening, setOpening] = React.useState<TbOpeningPreview | null>(null);
  const [questions, setQuestions] = React.useState<ConversionQuestions | null>(null);
  const [accountsList, setAccountsList] = React.useState<Array<{ id: string; code: string; name: string }>>([]);
  const [choices, setChoices] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState<null | 'reading' | 'rehearse' | 'run'>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [rehearsal, setRehearsal] = React.useState<ConversionResult | null>(null);
  const [done, setDone] = React.useState<ConversionResult | null>(null);
  const [over, setOver] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const questionsRef = React.useRef<HTMLDivElement>(null);

  // A rehearsal stopped to ask: bring the question into view and put the cursor on its first
  // drop-down. It appears above the Rehearse button that was just clicked, where it is easy to miss.
  React.useEffect(() => {
    if (!questions) return;
    questionsRef.current?.scrollIntoView({ block: 'center' });
    questionsRef.current?.querySelector('select')?.focus({ preventScroll: true });
  }, [questions]);

  // A change to the files or the choices makes any rehearsal out of date.
  const refresh = React.useCallback(async (next: Upload[], nextChoices: Record<string, string>) => {
    setRehearsal(null);
    setQuestions(null);
    setError(null);
    if (!next.length) {
      setPlan(null);
      setOpening(null);
      return;
    }
    setBusy('reading');
    try {
      const p = await api.post<ConversionPlan>('/api/conversion', { action: 'plan', files: next });
      setPlan(p);
      if (p.files.some((f) => f.kind === 'trial-balance' && !f.problems.length) && !p.files.some((f) => f.kind === 'iif-lists')) {
        setOpening(await api.post<TbOpeningPreview>('/api/conversion', { action: 'opening', files: next, accounts: nextChoices }));
      } else {
        setOpening(null);
      }
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  }, []);

  React.useEffect(() => {
    api
      .get<Array<{ id: string; code: string; name: string }>>('/api/accounts')
      .then((a) => setAccountsList(Array.isArray(a) ? a : []))
      .catch(() => {});
  }, []);

  async function add(list: FileList | File[]) {
    const read = await Promise.all(Array.from(list).map(async (f) => ({ name: f.name, data: await readBase64(f) })));
    const next = [...files.filter((f) => !read.some((r) => r.name === f.name)), ...read];
    setFiles(next);
    await refresh(next, keepChoices());
  }

  async function remove(name: string) {
    const next = files.filter((f) => f.name !== name);
    setFiles(next);
    await refresh(next, keepChoices());
  }

  // New files, new chart: answers given by account code go; the next rehearsal asks again.
  function keepChoices(): Record<string, string> {
    const kept = Object.fromEntries(Object.entries(choices).filter(([, v]) => !byCode(v)));
    setChoices(kept);
    return kept;
  }

  async function go(action: 'rehearse' | 'run') {
    setBusy(action);
    setError(null);
    try {
      const r = await api.post<ConversionResult>('/api/conversion', { action, files, accounts: choices });
      if (action === 'rehearse') setRehearsal(r);
      else setDone(r);
    } catch (err) {
      // Stopped to ask which account some Trial Balance lines belong to: that is step 3, not an error.
      const asked = questionsOf(err);
      if (asked) {
        setRehearsal(null);
        setQuestions(asked);
      } else {
        setError(message(err));
      }
    } finally {
      setBusy(null);
    }
  }

  const found = new Set(plan?.files.filter((f) => !f.problems.length).map((f) => f.kind) ?? []);
  // The lines to choose an account for, and the chart to choose from: what a stopped rehearsal
  // sent back (accounts by code), or the Trial Balance against the chart in the company (by id).
  const ask = questions
    ? {
        lines: questions.unmatched,
        options: questions.accounts.map((a) => ({ value: a.ref, label: [a.code, a.name].filter(Boolean).join(' ') })),
        why: 'The rehearsal stopped here: once your lists are in, these lines still have no matching account. Choose one for each, then rehearse again.',
      }
    : {
        lines: opening?.lines.filter((l) => !l.account) ?? [],
        options: accountsList.map((a) => ({ value: a.id, label: [a.code, a.name].filter(Boolean).join(' ') })),
        why: 'They have no matching account in your chart of accounts.',
      };
  const unmatched = ask.lines.filter((l) => !choices[l.key]);
  const ready = !!plan && !plan.problems.length && unmatched.length === 0 && !busy;

  if (done) {
    return (
      <div className="space-y-3" data-testid="conversion-done">
        <p className="flex items-center gap-2 font-semibold text-navy">
          <CheckCircle2 className="h-5 w-5 text-emerald-600" /> Your books are converted.
        </p>
        <ul className="list-disc pl-5 text-sm text-navy/80">
          {done.steps.map((s) => (
            <li key={s.key}>
              <b>{s.label}:</b> {s.summary}
            </li>
          ))}
        </ul>
        {done.card && <ReportCardView card={done.card} />}
        <p className="text-sm text-navy/60">
          {done.runId ? (
            <>
              This report card is saved with the company.{' '}
              <Link href={`/reports/conversion-report-card?id=${done.runId}`} className="font-medium text-electric underline">
                Open it to sign and print
              </Link>
              . Then start entering from the day after {done.plan.balancesAsOf}.
            </>
          ) : (
            <>Start entering from the day after {done.plan.balancesAsOf}.</>
          )}
        </p>
        {done.runId && <AfterConversion runId={done.runId} />}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div>
        <h3 className="font-semibold text-navy">1. Export these from QuickBooks Desktop</h3>
        <ul className="mt-2 space-y-2">
          {CHECKLIST.map((c) => (
            <li key={c.kind} className="flex gap-2 text-sm">
              {found.has(c.kind) ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-label="received" />
              ) : (
                <Circle className="mt-0.5 h-4 w-4 shrink-0 text-navy/30" aria-label="not yet" />
              )}
              <span>
                <b className="text-navy">{c.title}</b>
                {c.required && <span className="text-navy/50"> (needed)</span>}
                <br />
                <span className="text-navy/60">{c.how}</span>
              </span>
            </li>
          ))}
        </ul>
      </div>

      <div>
        <h3 className="font-semibold text-navy">2. Drop all the files here</h3>
        <div
          data-own-drop=""
          data-testid="conversion-drop"
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            if (e.dataTransfer.files.length) void add(e.dataTransfer.files);
          }}
          className={`mt-2 flex flex-col items-center gap-2 rounded-xl border-2 border-dashed p-6 text-center text-sm ${
            over ? 'border-electric bg-electric/5' : 'border-slate-200'
          }`}
        >
          <FileUp className="h-6 w-6 text-navy/40" aria-hidden="true" />
          <span className="text-navy/70">Drop the files in any order, or</span>
          <Button type="button" variant="secondary" onClick={() => inputRef.current?.click()}>
            Choose files
          </Button>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            aria-label="Choose QuickBooks files"
            accept=".iif,.csv,.xlsx,.pdf"
            onChange={(e) => {
              if (e.target.files?.length) void add(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
        {busy === 'reading' && (
          <p className="mt-2 flex items-center gap-2 text-sm text-navy/60">
            <Loader2 className="h-4 w-4 animate-spin" /> Reading the files…
          </p>
        )}
        {plan && (
          <ul className="mt-3 space-y-2" aria-label="Files">
            {plan.files.map((f) => (
              <li key={f.name} className="rounded-lg border border-slate-100 p-3 text-sm">
                <div className="flex items-center gap-2">
                  {f.notUsed ? (
                    <Badge tone="neutral">Not used</Badge>
                  ) : (
                    <Badge tone={f.problems.length ? 'danger' : 'success'}>{f.problems.length ? 'Needs a new export' : 'OK'}</Badge>
                  )}
                  <span className="font-medium text-navy">{f.label}</span>
                  <span className="text-navy/50">({f.name})</span>
                  <button type="button" className="ml-auto text-xs text-navy/50 underline" onClick={() => void remove(f.name)}>
                    Remove
                  </button>
                </div>
                {f.problems.map((p) => (
                  <p key={p} className="mt-1 text-red-700">
                    {p}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        )}
        {plan && plan.problems.filter((p) => !plan.files.some((f) => p.startsWith(`${f.name}:`))).length > 0 && (
          <ul className="mt-2 list-disc pl-5 text-sm text-red-700" aria-label="Problems">
            {plan.problems
              .filter((p) => !plan.files.some((f) => p.startsWith(`${f.name}:`)))
              .map((p) => (
                <li key={p}>{p}</li>
              ))}
          </ul>
        )}
        {plan && plan.notes.length > 0 && (
          <ul className="mt-2 list-disc pl-5 text-sm text-navy/60" aria-label="Notes">
            {plan.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
      </div>

      {ask.lines.length > 0 && (
        <div data-testid="conversion-questions" ref={questionsRef}>
          <h3 className="font-semibold text-navy">3. Choose an account for these Trial Balance lines</h3>
          <p className="text-sm text-navy/60" role={questions ? 'status' : undefined}>
            {ask.why}
          </p>
          <ul className="mt-2 space-y-2">
            {ask.lines.map((l) => (
              <li key={l.key} className="flex items-center gap-3 text-sm">
                <span className="w-64 truncate text-navy">{l.label}</span>
                <span className="w-28 text-right tabular-nums text-navy/70">{formatCurrency(l.balance)}</span>
                <Select
                  aria-label={`Account for ${l.label}`}
                  value={choices[l.key] ?? ''}
                  onChange={(e) => {
                    const next = { ...choices, [l.key]: e.target.value };
                    if (!e.target.value) delete next[l.key];
                    setChoices(next);
                    setRehearsal(null);
                  }}
                  className="max-w-xs"
                >
                  <option value="">Choose an account…</option>
                  {ask.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="space-y-3">
        <h3 className="font-semibold text-navy">{ask.lines.length ? '4' : '3'}. Rehearse, then convert</h3>
        <p className="text-sm text-navy/60">
          Rehearse does the whole conversion and then throws it away, so you see exactly what will happen. Nothing is
          saved until you click Convert, and then it is all of it or none.
        </p>
        <div className="flex gap-2">
          <Button type="button" variant="secondary" disabled={!ready} onClick={() => void go('rehearse')}>
            {busy === 'rehearse' ? 'Rehearsing…' : 'Rehearse'}
          </Button>
          <Button type="button" disabled={!ready || !rehearsal} onClick={() => void go('run')}>
            {busy === 'run' ? 'Converting…' : 'Convert'}
          </Button>
        </div>
        {rehearsal && (
          <div className="rounded-lg bg-slate-50 p-3 text-sm" data-testid="conversion-rehearsal">
            <p className="font-medium text-navy">The rehearsal worked. Convert would do this (nothing is saved yet):</p>
            <ul className="mt-1 list-disc pl-5 text-navy/80">
              {rehearsal.steps.map((s) => (
                <li key={s.key}>
                  <b>{s.label}:</b> {s.summary}
                </li>
              ))}
            </ul>
            {rehearsal.card && (
              <div className="mt-3">
                <ReportCardView card={rehearsal.card} rehearsal />
              </div>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
