/**
 * Conversion Assistant, phase 3: plan and run a whole "Start fresh" conversion from the files the
 * person dropped (_vr_tmp/CONVERSION-ASSISTANT-PLAN.md).
 *
 *   planConversion(files)        what each file is (identify.ts) and the steps, in order, with
 *                                anything missing or wrong. Writes nothing.
 *   runConversion(ctx, files)    every step inside ONE database transaction: all of it or none.
 *                                `rehearse: true` does the complete conversion and rolls it back,
 *                                so the person sees exactly what it would do before anything is
 *                                saved (this replaces a post-run Undo: restoring a backup makes a
 *                                new company, it does not roll this one back).
 *
 * Start fresh, in order: the lists IIF (chart of accounts replaces the one in the file, then
 * customers, vendors, items…) → the Trial Balance as one opening entry (trialBalanceOpening.ts)
 * → open invoices → unpaid bills, both with `alreadyInGl: true` so they offset the A/R and A/P
 * balances the Trial Balance brought instead of adding to them.
 *
 * Last, still inside the transaction, the report card (reportCard.ts) compares the books with the
 * QuickBooks files. A rehearsal returns it; a real run also saves it with the run
 * (conversion_runs), so the proof stays with the company.
 */
import { type ServiceContext, ServiceError, inTransaction, validation } from '../_base';
import { importIIF, type ImportCounts } from '../qbImport';
import { importOpenItems, type OpenItemsResult } from '../openItemsImport';
import { identifyFiles, QB_EXPORT_PATHS, type ConversionFileKind, type IdentifiedFile } from './identify';
import { accountChoices, previewTbOpening, runTbOpening, type AccountChoice, type TbOpeningResult } from './trialBalanceOpening';
import { buildReportCard, saveConversionRun, type ReportCard } from './reportCard';

export type ConversionPath = 'start-fresh';

export interface ConversionFile {
  name: string;
  bytes: Uint8Array;
}

export type ConversionStepKey = 'lists' | 'opening' | 'open-invoices' | 'unpaid-bills';

export interface ConversionStep {
  key: ConversionStepKey;
  label: string;
  file: string;
}

export interface ConversionPlan {
  path: ConversionPath;
  files: IdentifiedFile[];
  steps: ConversionStep[];
  /** The day the opening balances are dated (the Trial Balance's "As of"); Ironbooks starts the day after. */
  balancesAsOf: string | null;
  /** Anything that stops the conversion, each with what to do. */
  problems: string[];
  /** Worth knowing, does not stop it. */
  notes: string[];
}

export interface ConversionStepResult {
  key: ConversionStepKey;
  label: string;
  file: string;
  summary: string;
  lists?: ImportCounts;
  opening?: TbOpeningResult;
  openItems?: OpenItemsResult;
}

export interface ConversionResult {
  plan: ConversionPlan;
  rehearsal: boolean;
  steps: ConversionStepResult[];
  /** Ironbooks against QuickBooks once every step is done (reportCard.ts). */
  card: ReportCard;
  /** The saved run (conversion_runs); null for a rehearsal, which saves nothing. */
  runId: string | null;
}

/**
 * What the conversion has to ask before it can go on: Trial Balance lines with no matching account
 * once the lists are in. It comes back as the `details.questions` of the VALIDATION error that
 * stops a rehearsal (or a run); nothing is saved. Answer by sending `accounts`:
 * { [line key]: the chosen account's ref }, and rehearse again.
 */
export interface ConversionQuestions {
  unmatched: Array<{ key: string; label: string; balance: string }>;
  /** The chart as it is at that point of the conversion (after the lists file, when there is one). */
  accounts: AccountChoice[];
}

/** The questions carried by a conversion error's details, if any. */
export function conversionQuestions(details: unknown): ConversionQuestions | null {
  const q = (details as { questions?: ConversionQuestions } | null | undefined)?.questions;
  return q && Array.isArray(q.unmatched) && Array.isArray(q.accounts) ? q : null;
}

const STEP_OF: Partial<Record<ConversionFileKind, { key: ConversionStepKey; label: string }>> = {
  'iif-lists': { key: 'lists', label: 'Chart of accounts and lists' },
  'trial-balance': { key: 'opening', label: 'Opening balances from the Trial Balance' },
  'open-invoices': { key: 'open-invoices', label: 'Open invoices' },
  'unpaid-bills': { key: 'unpaid-bills', label: 'Unpaid bills' },
};
const ORDER: ConversionStepKey[] = ['lists', 'opening', 'open-invoices', 'unpaid-bills'];

/** What the files are and the steps they make, in order. Writes nothing. */
export async function planConversion(files: ConversionFile[], path: ConversionPath = 'start-fresh'): Promise<ConversionPlan> {
  const identified = await identifyFiles(files);
  const problems: string[] = [];
  const notes: string[] = [];
  const steps: ConversionStep[] = [];
  // A lists IIF that brings the chart of accounts (an IIF of customers alone does not).
  const hasChart = identified.some((f) => f.kind === 'iif-lists' && f.iifSections?.includes('ACCNT'));
  // Said once, by the Account Listing's note or by the closing note on a missing lists IIF.
  let chartNoted = false;
  for (const f of identified) {
    // A General Ledger or an Account Listing is recognised but not used: what is wrong with its
    // export cannot stop the conversion, so it is not shown as a problem.
    if (f.kind === 'general-ledger' || f.kind === 'account-list') {
      f.problems = [];
      f.notUsed = true;
      if (f.kind === 'general-ledger') {
        notes.push(`${f.name}: a General Ledger is not needed to start fresh (the Trial Balance brings the balances); it is left out.`);
      } else if (hasChart) {
        notes.push(`${f.name}: an Account Listing is not needed when the lists IIF has the chart of accounts; it is left out.`);
      } else if (!chartNoted) {
        chartNoted = true;
        notes.push(
          `${f.name}: an Account Listing is not used; it is left out. To bring the chart of accounts, add the lists IIF (${QB_EXPORT_PATHS['iif-lists']}); without it, the Trial Balance is matched to the chart of accounts already in this company file.`,
        );
      } else {
        notes.push(`${f.name}: an Account Listing is not used; it is left out.`);
      }
      continue;
    }
    for (const p of f.problems) problems.push(`${f.name}: ${p}`);
    const step = STEP_OF[f.kind];
    if (!step) continue;
    if (steps.some((s) => s.key === step.key)) {
      problems.push(`Two files are both "${step.label}" (${steps.find((s) => s.key === step.key)!.file} and ${f.name}). Keep one.`);
      continue;
    }
    steps.push({ ...step, file: f.name });
  }
  steps.sort((a, b) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key));

  const tb = identified.find((f) => f.kind === 'trial-balance');
  const balancesAsOf = tb?.dates.asOf ?? null;
  if (!tb) {
    const listing = identified.find((f) => f.kind === 'account-list');
    problems.push(
      `Add the Trial Balance as of the day before you start in Ironbooks (Reports → Accountant & Taxes → Trial Balance)${
        listing ? `. ${listing.name} is an Account Listing, which has no "As of" date, so it cannot stand in for it` : ''
      }.`,
    );
  }
  if (!steps.some((s) => s.key === 'lists') && !chartNoted) {
    notes.push('No lists IIF: the Trial Balance is matched to the chart of accounts already in this company file.');
  }
  for (const kind of ['open-invoices', 'unpaid-bills'] as const) {
    const f = identified.find((x) => x.kind === kind);
    if (f && balancesAsOf && f.dates.asOf && f.dates.asOf !== balancesAsOf) {
      problems.push(`${f.name} is as of ${f.dates.asOf}, the Trial Balance as of ${balancesAsOf}. Export both as of the same day.`);
    }
  }
  if (tb && !identified.some((f) => f.kind === 'open-invoices')) {
    notes.push('No Open Invoices report: any A/R balance comes in as one total, without the invoices behind it.');
  }
  if (tb && !identified.some((f) => f.kind === 'unpaid-bills')) {
    notes.push('No Unpaid Bills report: any A/P balance comes in as one total, without the bills behind it.');
  }
  return { path, files: identified, steps, balancesAsOf, problems, notes };
}

class Rehearsal extends Error {
  constructor(
    readonly steps: ConversionStepResult[],
    readonly card: ReportCard,
  ) {
    super('rehearsal');
  }
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
/** "1 invoice", "3 invoices". */
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * Run the whole conversion in one transaction (all of it or none). Refused while the plan has
 * problems. `accounts`: choices for Trial Balance lines the chart had no match for. Lines still
 * without an account stop it with a VALIDATION error whose details carry the questions
 * (ConversionQuestions).
 */
export async function runConversion(
  ctx: ServiceContext,
  files: ConversionFile[],
  opts: { path?: ConversionPath; rehearse?: boolean; accounts?: Record<string, string> } = {},
): Promise<ConversionResult> {
  const plan = await planConversion(files, opts.path ?? 'start-fresh');
  if (plan.problems.length) throw validation(plan.problems.join(' '));
  const fileOf = (name: string) => files.find((f) => f.name === name)!;
  const work = async (tx: ServiceContext): Promise<ConversionStepResult[]> => {
    const out: ConversionStepResult[] = [];
    for (const step of plan.steps) {
      const file = fileOf(step.file);
      const base = { key: step.key, label: step.label, file: step.file };
      if (step.key === 'lists') {
        const lists = await importIIF(tx, Buffer.from(file.bytes).toString('utf8'), { replaceStarterChart: true });
        // Accounts the file has that the books already had (a new company's starter accounts)
        // are part of the chart that came over: count them, and say how many were new.
        const had = lists.issues.filter((i) => i.entity === 'account' && i.reason === 'duplicate').length;
        const chart = had ? `${count(lists.accounts + had, 'account')} (${lists.accounts} new, ${had} already there)` : count(lists.accounts, 'account');
        out.push({
          ...base,
          lists,
          summary: `${chart}, ${count(lists.customers, 'customer')}, ${count(lists.vendors, 'vendor')}, ${count(lists.items, 'item')}`,
        });
      } else if (step.key === 'opening') {
        // Only now is the chart the one the Trial Balance is matched to (the lists step just
        // brought it). Lines with no match are a question for the person, not a dead end: stop
        // here (everything rolls back) and hand back the lines and the chart to choose from.
        const preview = await previewTbOpening(tx, { file, accounts: opts.accounts });
        if (preview.unmatched && preview.totals.balanced) {
          const questions: ConversionQuestions = {
            unmatched: preview.lines.filter((l) => !l.account).map((l) => ({ key: l.key, label: l.label, balance: l.balance })),
            accounts: await accountChoices(tx),
          };
          const n = questions.unmatched.length;
          throw validation(
            `${n} Trial Balance ${n === 1 ? 'line has' : 'lines have'} no matching account in the chart of accounts. Choose an account for ${n === 1 ? 'it' : 'each one'}, then rehearse again. Nothing was saved.`,
            { questions },
          );
        }
        const opening = await runTbOpening(tx, { file, accounts: opts.accounts });
        out.push({
          ...base,
          opening,
          summary: opening.posted ? `${count(opening.preview.toPost, 'account balance')} as of ${opening.preview.asOf}` : 'Already in the books: nothing to post',
        });
      } else {
        const side = step.key === 'open-invoices' ? 'ar' : 'ap';
        const openItems = await importOpenItems(tx, { file: { name: file.name, data: b64(file.bytes) }, side, alreadyInGl: true });
        const n = side === 'ar' ? openItems.invoices : openItems.bills;
        out.push({ ...base, openItems, summary: `${count(n, side === 'ar' ? 'invoice' : 'bill')}${openItems.credits ? `, ${count(openItems.credits, 'credit')}` : ''}` });
      }
    }
    return out;
  };
  try {
    const saved = await inTransaction(ctx, async (tx) => {
      const steps = await work(tx);
      const card = await buildReportCard(tx, { files, plan, steps, accounts: opts.accounts });
      if (opts.rehearse) throw new Rehearsal(steps, card);
      const runId = await saveConversionRun(tx, { files, plan, steps, card });
      return { steps, card, runId };
    });
    return { plan, rehearsal: false, ...saved };
  } catch (err) {
    if (err instanceof Rehearsal) return { plan, rehearsal: true, steps: err.steps, card: err.card, runId: null };
    if (err instanceof ServiceError) throw err;
    throw err;
  }
}
