'use client';
/**
 * Conversion Assistant: a conversion from QuickBooks Desktop on one screen
 * (_vr_tmp/CONVERSION-ASSISTANT-PLAN.md, phase 4). POST /api/conversion does the work
 * (lib/services/conversion).
 *
 *   0. How much history: "Start fresh" (the balances on the day before you start) or "Full
 *      history" (every transaction from the General Ledger). Every request carries the choice.
 *   1. The export checklist for that choice: the reports to export, ticked as each file arrives.
 *   2. One drop zone for every file (any order). Each file shows what it was recognised as, or
 *      what is wrong with it and how to export it again (action "plan").
 *   3. Trial Balance lines the chart has no match for: choose the account. Without a lists file
 *      the chart is the one in the company, so they are known at once (action "opening"). With a
 *      lists file the chart only exists during the conversion: Rehearse comes back with the lines
 *      and that chart to choose from (the error's details.questions), then rehearse again. Without
 *      a lists file a line can also get a new account ("Add it as a new account…", the Add Account
 *      window), made in the company's chart at once.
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
import { AddAccountModal, type Account } from '@/components/accounts/AccountForm';
import { ReportCardView } from './ReportCardView';
import { AfterConversion, notifyConversionChecklistChanged } from './AfterConversion';
import type { ConversionPath, ConversionPlan, ConversionQuestions, ConversionResult } from '@/lib/services/conversion/run';
import type { TbOpeningPreview } from '@/lib/services/conversion/trialBalanceOpening';
import type { ConversionFileKind } from '@/lib/services/conversion/identify';

interface Upload {
  name: string;
  data: string;
}

type ChecklistLine = { kind: ConversionFileKind; title: string; how: string; required?: boolean };

const LISTS_LINE: ChecklistLine = {
  kind: 'iif-lists',
  title: 'Your lists (chart of accounts, customers, vendors, items)',
  how: 'File → Utilities → Export → Lists to IIF Files. Tick every list, save one .IIF file.',
};

/** What to export from QuickBooks Desktop for each choice (menu paths as in identify.ts). */
const CHECKLIST: Record<ConversionPath, ChecklistLine[]> = {
  'start-fresh': [
    LISTS_LINE,
    {
      kind: 'trial-balance',
      title: 'Trial Balance as of the day before you start in Ironbooks',
      how: 'Reports → Accountant & Taxes → Trial Balance. Dates: that one day. Accrual basis. Every sub-account showing (not collapsed). Excel or CSV.',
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
  ],
  'full-history': [
    LISTS_LINE,
    {
      kind: 'general-ledger',
      title: 'General Ledger with every transaction to bring',
      how: 'Reports → Accountant & Taxes → General Ledger. Dates: from the first day you want to keep to your last day in QuickBooks. Accrual basis. Excel, CSV or PDF.',
      required: true,
    },
    {
      kind: 'trial-balance',
      title: "Trial Balance as of the General Ledger's last day",
      how: 'Reports → Accountant & Taxes → Trial Balance. Dates: that last day. Accrual basis. Every sub-account showing (not collapsed). Excel or CSV. Every balance is checked against it.',
      required: true,
    },
    {
      kind: 'open-invoices',
      title: 'Open Invoices, same date',
      how: 'Reports → Customers & Receivables → Open Invoices, as of that last day. Excel or CSV.',
    },
    {
      kind: 'unpaid-bills',
      title: 'Unpaid Bills, same date',
      how: 'Reports → Vendors & Payables → Unpaid Bills Detail, as of that last day. Excel or CSV.',
    },
  ],
};

/** The two choices of "How much history?", as the person reads them. */
const PATHS: Array<{ value: ConversionPath; title: string; detail: string }> = [
  {
    value: 'start-fresh',
    title: 'Start fresh on a date (recommended)',
    detail: 'Your balances on the day before you start, your lists, and every open invoice and unpaid bill. Old transactions stay in QuickBooks.',
  },
  {
    value: 'full-history',
    title: 'Full history',
    detail: 'Every transaction from the General Ledger, checked against the Trial Balance, plus the same lists, open invoices and unpaid bills.',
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

/** The account question's last option: set up the account the chart is missing (never sent to the server). */
const NEW_ACCOUNT = '__new_account__';

/**
 * Number and name of a Trial Balance line's own account (its last segment), to start the Add
 * Account window with: '60000 · Automobile:60100 · Fuel' → { code: '60100', name: 'Fuel' }.
 */
export function newAccountFromLine(label: string): { code: string; name: string } {
  const leaf = (label.split(':').pop() ?? label).replace(/\s+/g, ' ').trim();
  const m = /^([A-Za-z0-9][\w.-]*)\s*[·•]\s*(.+)$/.exec(leaf) ?? /^(\d[\d.-]*)\s+-\s+(.+)$/.exec(leaf);
  return m ? { code: m[1], name: m[2].trim() } : { code: '', name: leaf };
}

export function ConversionAssistant() {
  const [path, setPath] = React.useState<ConversionPath>('start-fresh');
  const [files, setFiles] = React.useState<Upload[]>([]);
  const [plan, setPlan] = React.useState<ConversionPlan | null>(null);
  const [opening, setOpening] = React.useState<TbOpeningPreview | null>(null);
  const [questions, setQuestions] = React.useState<ConversionQuestions | null>(null);
  const [accountsList, setAccountsList] = React.useState<Array<{ id: string; code: string; name: string }>>([]);
  const [choices, setChoices] = React.useState<Record<string, string>>({});
  /** The Trial Balance line whose missing account is being set up in the Add Account window. */
  const [adding, setAdding] = React.useState<{ key: string; label: string } | null>(null);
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

  // A change to the files (or to how much history) makes the plan and any rehearsal out of date:
  // read the files again.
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
      const p = await api.post<ConversionPlan>('/api/conversion', { action: 'plan', path, files: next });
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
      // Only a start fresh posts the Trial Balance line by line, so only there can a line need an
      // account. In a full history the General Ledger import adds any account the chart lacks.
      if (path === 'start-fresh' && p.files.some((f) => f.kind === 'trial-balance' && !f.problems.length) && !lists) {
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
  }, [path]);

  // Whenever the files change (a drop, Remove) or the history choice does, whichever came last.
  React.useEffect(() => {
    void refresh(files, choicesRef.current);
  }, [files, refresh]);

  function choosePath(next: ConversionPath) {
    if (next === path) return;
    // A rehearsal on its way was made for the other choice: it must not enable Convert.
    inputsRev.current++;
    setPath(next);
  }

  React.useEffect(() => {
    api
      .get<Array<{ id: string; code: string; name: string }>>('/api/accounts')
      .then((a) => setAccountsList(Array.isArray(a) ? a : []))
      .catch(() => {});
  }, []);

  // New files, new chart: answers given by account code go; the next rehearsal asks again.
  const dropCodeChoices = () => setChoices((prev) => Object.fromEntries(Object.entries(prev).filter(([, v]) => !byCode(v))));

  async function add(list: FileList | File[]) {
    const arr = Array.from(list);
    const MAX_BYTES = 60 * 1024 * 1024;
    const oversized = arr.find((f) => f.size > MAX_BYTES);
    if (oversized) {
      setError(`"${oversized.name}" is larger than 60 MB. Export a smaller date range or split the file in QuickBooks.`);
      return;
    }
    setReading((n) => n + 1);
    try {
      const read = await Promise.all(arr.map(async (f) => ({ name: f.name, data: await readBase64(f) })));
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

  /** The account chosen for a Trial Balance line ('' clears it): any rehearsal before it is out of date. */
  function choose(key: string, value: string) {
    inputsRev.current++;
    setChoices((prev) => {
      const next = { ...prev, [key]: value };
      if (!value) delete next[key];
      return next;
    });
    setRehearsal(null);
  }

  async function go(action: 'rehearse' | 'run') {
    const rev = inputsRev.current;
    setWorking(action);
    setError(null);
    try {
      const r = await api.post<ConversionResult>('/api/conversion', { action, path, files, accounts: choices });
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
      <fieldset disabled={!!working}>
        <legend className="font-semibold text-navy">How much history do you want to bring?</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {PATHS.map((p) => (
            <label
              key={p.value}
              className={`flex cursor-pointer gap-2 rounded-lg border p-3 text-sm ${path === p.value ? 'border-electric bg-electric/5' : 'border-slate-200'}`}
            >
              <input type="radio" name="conversion-path" value={p.value} checked={path === p.value} onChange={() => choosePath(p.value)} className="mt-0.5" />
              <span>
                <b className="text-navy">{p.title}</b>
                <br />
                <span className="text-navy/60">{p.detail}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div>
        <h3 className="font-semibold text-navy">1. Export these from QuickBooks Desktop</h3>
        <ul className="mt-2 space-y-2">
          {CHECKLIST[path].map((c) => (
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
                    // Not a choice yet: the line gets the account once the window has made it.
                    if (value === NEW_ACCOUNT) setAdding({ key: l.key, label: l.label });
                    else choose(l.key, value);
                  }}
                  className="max-w-xs"
                >
                  <option value="">Choose an account…</option>
                  {ask.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                  {/* Only for the chart in the company: with a lists file the chart exists only
                      during the conversion, so an account added now would not be in it. */}
                  {!questions && <option value={NEW_ACCOUNT}>Add it as a new account…</option>}
                </Select>
              </li>
            ))}
          </ul>
          {!questions && (
            <p className="mt-2 text-xs text-navy/50">
              No account fits? Choose &quot;Add it as a new account…&quot;: it goes into your chart of accounts now and the
              line uses it.
            </p>
          )}
        </div>
      )}

      {/* The account a Trial Balance line needs, set up in the company's chart (as Add Account on
          the Chart of Accounts would), starting from the line's own number and name. */}
      <AddAccountModal
        open={!!adding}
        initial={adding ? newAccountFromLine(adding.label) : undefined}
        accounts={accountsList as unknown as Account[]}
        onClose={() => setAdding(null)}
        onCreated={(a) => {
          setAccountsList((prev) => [...prev, a]);
          if (adding) choose(adding.key, a.id);
        }}
      />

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
