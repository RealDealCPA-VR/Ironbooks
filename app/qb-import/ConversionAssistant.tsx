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
import { AfterConversion, notifyConversionChecklistChanged } from './AfterConversion';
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
  // Two things can be in progress, each with its own flag: reading the files (file reads and plan
  // requests, counted) and a rehearsal or the conversion. One shared flag let a plan that came
  // back during a rehearsal turn the buttons on again.
  const [reading, setReading] = React.useState(0);
  const [working, setWorking] = React.useState<null | 'rehearse' | 'run'>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [rehearsal, setRehearsal] = React.useState<ConversionResult | null>(null);
  const [done, setDone] = React.useState<ConversionResult | null>(null);
  const [over, setOver] = React.useState(false);
  /** The files the plan on screen was made from: Rehearse waits until it is the files now held. */
  const [planFor, setPlanFor] = React.useState<Upload[] | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const questionsRef = React.useRef<HTMLDivElement>(null);
  /** Number of the latest plan request: an answer to an earlier one is out of date and is dropped. */
  const planSeq = React.useRef(0);
  /** Goes up with every change to the files or the choices: a rehearsal counts only if it is unchanged when it comes back. */
  const inputsRev = React.useRef(0);
  const choicesRef = React.useRef(choices);
  choicesRef.current = choices;
  /** Whether the files of the last plan had a lists IIF (it decides which chart the choices are from). */
  const hadLists = React.useRef(false);

  // A rehearsal stopped to ask: bring the question into view and put the cursor on its first
  // drop-down. It appears above the Rehearse button that was just clicked, where it is easy to miss.
  React.useEffect(() => {
    if (!questions) return;
    questionsRef.current?.scrollIntoView({ block: 'center' });
    questionsRef.current?.querySelector('select')?.focus({ preventScroll: true });
  }, [questions]);

  // A change to the files makes the plan and any rehearsal out of date: read the files again.
  const refresh = React.useCallback(async (next: Upload[], nextChoices: Record<string, string>) => {
    const mine = ++planSeq.current;
    setRehearsal(null);
    setQuestions(null);
    setError(null);
    if (!next.length) {
      setPlan(null);
      setPlanFor(null);
      setOpening(null);
      hadLists.current = false;
      return;
    }
    setReading((n) => n + 1);
    try {
      const p = await api.post<ConversionPlan>('/api/conversion', { action: 'plan', files: next });
      // The files changed again while this was on its way: the later request has the answer.
      if (mine !== planSeq.current) return;
      setPlan(p);
      setPlanFor(next);
      // With a lists IIF that has the chart of accounts, the chart is the file's; without one, the
      // company's (an IIF of customers alone brings no chart: planConversion). Such a file added or
      // removed changes which chart it is, so the accounts chosen from the other chart go (an
      // account of the company's chart can be one the file's chart replaces).
      const lists = p.files.some((f) => f.kind === 'iif-lists' && f.iifSections?.includes('ACCNT'));
      let use = nextChoices;
      if (lists !== hadLists.current) {
        hadLists.current = lists;
        use = {};
        // The choices as they are now, not as they were when this request began: one made while
        // it was on its way is from the other chart too.
        if (Object.keys(choicesRef.current).length) {
          inputsRev.current++;
          setChoices({});
        }
      }
      if (p.files.some((f) => f.kind === 'trial-balance' && !f.problems.length) && !lists) {
        const o = await api.post<TbOpeningPreview>('/api/conversion', { action: 'opening', files: next, accounts: use });
        if (mine !== planSeq.current) return;
        setOpening(o);
      } else {
        setOpening(null);
      }
    } catch (err) {
      if (mine === planSeq.current) setError(message(err));
    } finally {
      setReading((n) => n - 1);
    }
  }, []);

  // Whenever the files change (a drop, Remove), whichever change came last.
  React.useEffect(() => {
    void refresh(files, choicesRef.current);
  }, [files, refresh]);

  React.useEffect(() => {
    api
      .get<Array<{ id: string; code: string; name: string }>>('/api/accounts')
      .then((a) => setAccountsList(Array.isArray(a) ? a : []))
      .catch(() => {});
  }, []);

  // New files, new chart: answers given by account code go; the next rehearsal asks again.
  const dropCodeChoices = () => setChoices((prev) => Object.fromEntries(Object.entries(prev).filter(([, v]) => !byCode(v))));

  async function add(list: FileList | File[]) {
    setReading((n) => n + 1);
    try {
      const read = await Promise.all(Array.from(list).map(async (f) => ({ name: f.name, data: await readBase64(f) })));
      inputsRev.current++;
      // From the files as they are now, not as they were when this drop began: two drops read at
      // the same time both stay.
      setFiles((prev) => [...prev.filter((f) => !read.some((r) => r.name === f.name)), ...read]);
      dropCodeChoices();
    } catch (err) {
      setError(message(err));
    } finally {
      setReading((n) => n - 1);
    }
  }

  function remove(name: string) {
    inputsRev.current++;
    setFiles((prev) => prev.filter((f) => f.name !== name));
    dropCodeChoices();
  }

  async function go(action: 'rehearse' | 'run') {
    const rev = inputsRev.current;
    setWorking(action);
    setError(null);
    try {
      const r = await api.post<ConversionResult>('/api/conversion', { action, files, accounts: choices });
      // A conversion that ran is done, whatever happened on screen meanwhile. A rehearsal counts
      // only for the files and choices it was made from: if they changed while it ran, it is not
      // shown, so Convert cannot post a set that was never rehearsed.
      if (action === 'run') {
        setDone(r);
        // The list at the top of the page is for the latest conversion: that is now this one.
        notifyConversionChecklistChanged();
      } else if (rev === inputsRev.current) setRehearsal(r);
    } catch (err) {
      if (action === 'rehearse' && rev !== inputsRev.current) return;
      // Stopped to ask which account some Trial Balance lines belong to: that is step 3, not an error.
      const asked = questionsOf(err);
      if (asked) {
        setRehearsal(null);
        // A line is asked about only when no account could be used for it, so an answer already
        // given for it points at an account that is gone: forget it, and Rehearse waits for a new one.
        const again = new Set(asked.unmatched.map((l) => l.key));
        setChoices((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !again.has(k))));
        setQuestions(asked);
      } else {
        setError(message(err));
      }
    } finally {
      setWorking(null);
    }
  }

  const found = new Set(plan?.files.filter((f) => !f.problems.length).map((f) => f.kind) ?? []);
  // Every file held is listed, each with what the plan says of it once the plan has it. A file
  // the server would not read at all (an empty one, one too many) has no plan: listed from the
  // plan alone it could not be removed, and every later drop failed with it until a reload.
  const planned = new Map((plan?.files ?? []).map((f) => [f.name, f]));
  const listed = files.map((u) => ({ name: u.name, f: planned.get(u.name) }));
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
  // Ready when the plan on screen is the plan of the files now held, and nothing is in progress.
  const ready = !!plan && planFor === files && !plan.problems.length && unmatched.length === 0 && reading === 0 && !working;
  // Entries dated after the Trial Balance date on its accounts (known at once without a lists file;
  // with one, the rehearsal's report card shows them).
  const warnings = opening?.warnings ?? [];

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
          // While a rehearsal or the conversion runs, the files and choices stay as they were sent:
          // what comes back is then the result for what is on screen.
          aria-disabled={working ? true : undefined}
          onDragOver={(e) => {
            e.preventDefault();
            if (!working) setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            if (working) return;
            if (e.dataTransfer.files.length) void add(e.dataTransfer.files);
          }}
          className={`mt-2 flex flex-col items-center gap-2 rounded-xl border-2 border-dashed p-6 text-center text-sm ${
            over ? 'border-electric bg-electric/5' : 'border-slate-200'
          } ${working ? 'opacity-60' : ''}`}
        >
          <FileUp className="h-6 w-6 text-navy/40" aria-hidden="true" />
          <span className="text-navy/70">Drop the files in any order, or</span>
          <Button type="button" variant="secondary" disabled={!!working} onClick={() => inputRef.current?.click()}>
            Choose files
          </Button>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            disabled={!!working}
            aria-label="Choose QuickBooks files"
            accept=".iif,.csv,.xlsx,.pdf"
            onChange={(e) => {
              if (e.target.files?.length && !working) void add(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
        {reading > 0 && (
          <p className="mt-2 flex items-center gap-2 text-sm text-navy/60">
            <Loader2 className="h-4 w-4 animate-spin" /> Reading the files…
          </p>
        )}
        {listed.length > 0 && (
          <ul className="mt-3 space-y-2" aria-label="Files">
            {listed.map(({ name, f }) => (
              <li key={name} className="rounded-lg border border-slate-100 p-3 text-sm">
                <div className="flex items-center gap-2">
                  {f ? (
                    <>
                      {f.notUsed ? (
                        <Badge tone="neutral">Not used</Badge>
                      ) : (
                        <Badge tone={f.problems.length ? 'danger' : 'success'}>{f.problems.length ? 'Needs a new export' : 'OK'}</Badge>
                      )}
                      <span className="font-medium text-navy">{f.label}</span>
                      <span className="text-navy/50">({name})</span>
                    </>
                  ) : (
                    <span className="font-medium text-navy">{name}</span>
                  )}
                  <button
                    type="button"
                    className="ml-auto text-xs text-navy/50 underline disabled:no-underline disabled:opacity-50"
                    disabled={!!working}
                    onClick={() => remove(name)}
                  >
                    Remove
                  </button>
                </div>
                {f?.problems.map((p) => (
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
        {warnings.length > 0 && (
          <ul className="mt-2 list-disc pl-5 text-sm text-amber-800" aria-label="Warnings">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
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
                  disabled={!!working}
                  onChange={(e) => {
                    const value = e.target.value;
                    inputsRev.current++;
                    setChoices((prev) => {
                      const next = { ...prev, [l.key]: value };
                      if (!value) delete next[l.key];
                      return next;
                    });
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
            {working === 'rehearse' ? 'Rehearsing…' : 'Rehearse'}
          </Button>
          <Button type="button" disabled={!ready || !rehearsal} onClick={() => void go('run')}>
            {working === 'run' ? 'Converting…' : 'Convert'}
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
