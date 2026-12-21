/**
 * Conversion Assistant, phase 3: plan and run a whole conversion from the files the person
 * dropped (_vr_tmp/CONVERSION-ASSISTANT-PLAN.md). The person first picks how much history to
 * bring (ConversionPath): "Start fresh" on a date, or "Full history" from the General Ledger.
 *
 *   planConversion(files, path)  what each file is (identify.ts) and the steps, in order, with
 *                                anything missing or wrong. Writes nothing.
 *   runConversion(ctx, files)    every step inside ONE database transaction: all of it or none.
 *                                `rehearse: true` does the complete conversion and rolls it back,
 *                                so the person sees exactly what it would do before anything is
 *                                saved (this replaces a post-run Undo: restoring a backup makes a
 *                                new company, it does not roll this one back).
 *
 * Start fresh, in order: the lists IIF (chart of accounts replaces the one in the file, then
 * customers, vendors, items…; no balance of the file is posted, not the accounts' and not the
 * items' stock: listsOptions) → the Trial Balance as one opening entry (trialBalanceOpening.ts)
 * → open invoices → unpaid bills, both with `alreadyInGl: true` so they offset the A/R and A/P
 * balances the Trial Balance brought instead of adding to them (and `allowOverGl: true`: a report
 * that totals more than the Trial Balance's A/R or A/P goes on, and the report card shows it).
 *
 * Full history, in order: the same lists IIF → every transaction of the General Ledger
 * (qbGlImport.ts, the importer of the advanced screens, with the Trial Balance and any Account
 * Listing as its references: it proves every account against them or saves nothing) → open
 * invoices → unpaid bills, offset against the A/R and A/P the ledger brought, as above. The Trial
 * Balance, as of the ledger's last day, is needed: it is what the report card compares with.
 *
 * Last, still inside the transaction, the report card (reportCard.ts) compares the books with the
 * QuickBooks files. A rehearsal returns it; a real run also saves it with the run
 * (conversion_runs), so the proof stays with the company.
 */
import { decodeText } from '@/lib/textDecode';
import { eq, sql } from 'drizzle-orm';
import { accounts, items } from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { type ServiceContext, inTransaction, validation } from '../_base';
import { systemAccountIdOrNull } from '../accountRoles';
import { withImportLock } from '../importLock';
import { importIIF, type ImportCounts, type ImportIifOptions, type ImportIssue } from '../qbImport';
import { importOpenItems, type OpenItemsResult } from '../openItemsImport';
import { runGlImport, type GlImportResult } from '../qbGlImport';
import { dayBefore } from '../qbGlParse';
import { identifyFiles, QB_EXPORT_PATHS, type ConversionFileKind, type IdentifiedFile } from './identify';
import { accountChoices, previewTbOpening, runTbOpening, type AccountChoice, type TbOpeningResult } from './trialBalanceOpening';
import { buildReportCard, overGlNote, saveConversionRun, type ReportCard } from './reportCard';

/**
 * How much history the conversion brings, chosen first. 'start-fresh': the balances on one day
 * from the Trial Balance. 'full-history': every transaction from the General Ledger.
 */
export type ConversionPath = 'start-fresh' | 'full-history';
export const CONVERSION_PATHS: readonly ConversionPath[] = ['start-fresh', 'full-history'];

export interface ConversionFile {
  name: string;
  bytes: Uint8Array;
}

export type ConversionStepKey = 'lists' | 'opening' | 'history' | 'open-invoices' | 'unpaid-bills';

export interface ConversionStep {
  key: ConversionStepKey;
  label: string;
  file: string;
}

export interface ConversionPlan {
  path: ConversionPath;
  files: IdentifiedFile[];
  steps: ConversionStep[];
  /**
   * The day the books are converted to, and Ironbooks starts the day after: the Trial Balance's
   * "As of" (start fresh), or the General Ledger's last day (full history).
   */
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
  /** Full history: what the General Ledger import did, with its proof. */
  history?: GlImportResult;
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

type StepOf = Partial<Record<ConversionFileKind, { key: ConversionStepKey; label: string }>>;
const SHARED_STEPS: StepOf = {
  'iif-lists': { key: 'lists', label: 'Chart of accounts and lists' },
  'open-invoices': { key: 'open-invoices', label: 'Open invoices' },
  'unpaid-bills': { key: 'unpaid-bills', label: 'Unpaid bills' },
};
/**
 * The file each step is made from, per path. In a full history the Trial Balance (and an Account
 * Listing) is no step of its own: the General Ledger import checks against it, and so does the
 * report card.
 */
const STEP_OF: Record<ConversionPath, StepOf> = {
  'start-fresh': { ...SHARED_STEPS, 'trial-balance': { key: 'opening', label: 'Opening balances from the Trial Balance' } },
  'full-history': { ...SHARED_STEPS, 'general-ledger': { key: 'history', label: 'Every transaction from the General Ledger' } },
};
const ORDER: ConversionStepKey[] = ['lists', 'opening', 'history', 'open-invoices', 'unpaid-bills'];

/** What the General Ledger import offers when it refuses, and the assistant does not: where to find it. */
const ADVANCED_GL =
  'The assistant makes neither choice for you: to look at each difference, move it to QB Import Suspense or keep entries already in the books, ' +
  'import the General Ledger under "Import one file at a time (advanced)" instead.';

/** What the files are and the steps they make, in order. Writes nothing. */
export async function planConversion(files: ConversionFile[], path: ConversionPath = 'start-fresh'): Promise<ConversionPlan> {
  if (!CONVERSION_PATHS.includes(path)) throw validation('Choose how much history to bring: Start fresh or Full history.');
  const full = path === 'full-history';
  // Every step finds its file by name: with two files of one name, both steps got the first one.
  // (The assistant's screen replaces a file dropped again under the same name, so this is a
  // request made some other way.)
  const names = new Set<string>();
  for (const f of files) {
    if (names.has(f.name)) throw validation(`Two of the files are named "${f.name}". Rename one of them, or leave it out, then try again.`);
    names.add(f.name);
  }
  const identified = await identifyFiles(files);
  const problems: string[] = [];
  const notes: string[] = [];
  const steps: ConversionStep[] = [];
  // A lists IIF that brings the chart of accounts (an IIF of customers alone does not).
  const hasChart = identified.some((f) => f.kind === 'iif-lists' && f.iifSections?.includes('ACCNT'));
  // Said once, by the Account Listing's note or by the closing note on a missing lists IIF.
  let chartNoted = false;
  for (const f of identified) {
    // Starting fresh, a General Ledger or an Account Listing is recognised but not used: what is
    // wrong with its export cannot stop the conversion, so it is not shown as a problem. In a full
    // history both are used: the ledger is the history, the Account Listing gives each account's type.
    if (!full && (f.kind === 'general-ledger' || f.kind === 'account-list')) {
      f.problems = [];
      f.notUsed = true;
      if (f.kind === 'general-ledger') {
        notes.push(
          `${f.name}: a General Ledger is not needed to start fresh (the Trial Balance brings the balances); it is left out. To bring every transaction instead, choose Full history.`,
        );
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
    // Any other file the conversion does not use (a Balance Sheet, a Customer Balance Detail,
    // QuickBooks' own company file) is left out with the reason, as above: an extra file dropped
    // "to be safe" stopped the whole conversion until it was removed. A file that could not be
    // read stays a problem: it may be the very report the conversion needs.
    if (f.kind === 'unknown' && !f.unreadable) {
      notes.push(`${f.name} is left out. ${f.problems.join(' ')}`.trim());
      f.problems = [];
      f.notUsed = true;
      continue;
    }
    for (const p of f.problems) problems.push(`${f.name}: ${p}`);
    // What identify.ts noticed and does not stop the conversion (a Trial Balance that looks collapsed).
    for (const n of f.notes ?? []) notes.push(`${f.name}: ${n}`);
    const step = STEP_OF[path][f.kind];
    if (!step) continue;
    if (steps.some((s) => s.key === step.key)) {
      problems.push(`Two files are both "${step.label}" (${steps.find((s) => s.key === step.key)!.file} and ${f.name}). Keep one.`);
      continue;
    }
    steps.push({ ...step, file: f.name });
  }
  steps.sort((a, b) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key));

  if (full) return planFullHistory({ path, files: identified, steps, balancesAsOf: null, problems, notes });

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

/**
 * The rest of a full-history plan: the General Ledger is the history, and the Trial Balance as of
 * its last day is the check (the import proves every account against it, and the report card
 * compares with it). The open invoices and bills are as of that same day.
 */
function planFullHistory(plan: ConversionPlan): ConversionPlan {
  const { files, steps, problems, notes } = plan;
  const gl = files.find((f) => f.kind === 'general-ledger');
  const tbs = files.filter((f) => f.kind === 'trial-balance');
  const tb = tbs[0];
  const end = gl?.dates.end ?? null;
  if (!gl) {
    problems.push(
      `Add the General Ledger with every transaction to bring (${QB_EXPORT_PATHS['general-ledger']}; Dates: from the first day to keep to your last day in QuickBooks; accrual basis).`,
    );
  }
  if (!tb) {
    problems.push(
      `Add the Trial Balance as of the General Ledger's last day${end ? ` (${end})` : ''} (${QB_EXPORT_PATHS['trial-balance']}): every balance the General Ledger brings is checked against it.`,
    );
  } else if (tbs.length > 1) {
    problems.push(`Two files are both a Trial Balance (${tbs.map((f) => f.name).join(' and ')}). Keep the one as of the General Ledger's last day.`);
  } else if (end && tb.dates.asOf && tb.dates.asOf !== end) {
    problems.push(`${tb.name} is as of ${tb.dates.asOf}, and the General Ledger ends on ${end}. Export the Trial Balance as of ${end}.`);
  }
  const hasChart = files.some((f) => f.kind === 'iif-lists' && f.iifSections?.includes('ACCNT'));
  if (!hasChart) {
    const listing = files.some((f) => f.kind === 'account-list');
    notes.push(
      `No lists IIF with the chart of accounts: each account of the General Ledger is matched to the chart already in this company file, and the ones it does not have are added${
        listing ? ', with the type the Account Listing gives' : `, with the type worked out from the ledger (add the Account Listing, ${QB_EXPORT_PATHS['account-list']}, for the exact types)`
      }.`,
    );
  }
  for (const kind of ['open-invoices', 'unpaid-bills'] as const) {
    const f = files.find((x) => x.kind === kind);
    if (f && end && f.dates.asOf && f.dates.asOf !== end) {
      problems.push(`${f.name} is as of ${f.dates.asOf}, and the General Ledger ends on ${end}. Export it as of ${end}.`);
    }
  }
  if (gl && !files.some((f) => f.kind === 'open-invoices')) {
    notes.push('No Open Invoices report: the A/R balance comes from the General Ledger, without the open invoices behind it.');
  }
  if (gl && !files.some((f) => f.kind === 'unpaid-bills')) {
    notes.push('No Unpaid Bills report: the A/P balance comes from the General Ledger, without the bills behind it.');
  }
  return { ...plan, balancesAsOf: end };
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
 * How the lists file is imported in a conversion: it brings the lists and posts no balance at all,
 * because the Trial Balance brings every one of them.
 *
 *   - postOpeningBalances: false. Left to its default, the IIF import posts each account's
 *     OBAMOUNT for a file Ironbooks made itself or one that also has transactions, dated today:
 *     after the Trial Balance date, so on top of the balance the Trial Balance brings.
 *   - postOpeningStock: false. Each item keeps its quantity on hand and value, and no "Opening
 *     quantity on hand" entry is posted. That entry is dated today too, and doubled Inventory.
 *   - openingBalanceDate: the Trial Balance date. With nothing posted, the only thing it dates is
 *     each item's stock (an item with its own as-of date in the file keeps that). Left out, the
 *     stock was dated the day of the conversion, and a Physical Count works out the quantity at
 *     its own date: a count dated before that day took the quantity for 0 and added the whole
 *     count on top (100 on hand, 120 counted as of the Trial Balance date: 220 on hand).
 */
const listsOptions = (balancesAsOf: string | null): ImportIifOptions => ({
  replaceStarterChart: true,
  postOpeningBalances: false,
  postOpeningStock: false,
  ...(balancesAsOf ? { openingBalanceDate: balancesAsOf } : {}),
});

/** Notes of the IIF import that tell the person to import the file again another way: advice for the import screens. */
const isBalanceNote = (i: ImportIssue) =>
  i.reason === 'note' &&
  ((i.entity === 'list' && /\(OBAMOUNT\)/.test(i.name)) || (i.entity === 'account' && /\(OBAMOUNT\) for this account\. It was not posted/.test(i.message)));
const isStockNote = (i: ImportIssue) => i.entity === 'item' && i.reason === 'note' && /^Quantity on hand imported without /i.test(i.message);

/**
 * The IIF import says, account by account, that the balance in the file was not posted, and to
 * import the file again with "Post account balances from this file" ticked. Inside a conversion
 * that is one line per balance-sheet account of advice nobody can follow, and wrong: the Trial
 * Balance (in a full history, the General Ledger) brings the balances. One line says so instead;
 * the same for the items' stock.
 */
function tidyListsNotes(lists: ImportCounts, path: ConversionPath): { stockItems: string[] } {
  // Items whose stock came in without a journal entry: all of them, with postOpeningStock: false.
  const stock = lists.openingStock?.unposted ?? 0;
  const stockItems = lists.issues.filter(isStockNote).map((i) => i.name);
  const notes: ImportIssue[] = [];
  if (lists.issues.some(isBalanceNote)) {
    notes.push({
      entity: 'list',
      name: 'Account balances',
      reason: 'note',
      message: `The account balances in this file are not used: the ${path === 'full-history' ? 'General Ledger' : 'Trial Balance'} brings every account balance.`,
    });
  }
  if (stock) {
    // What the Trial Balance brings for these items is known only after its own step: the rest of
    // the sentence is written then (stockAgainstTrialBalance).
    notes.push({ entity: 'list', name: STOCK_NOTE, reason: 'note', message: `${stockCameIn(stock, null)}.` });
  }
  lists.issues = [...notes, ...lists.issues.filter((i) => !isBalanceNote(i) && !isStockNote(i))];
  return { stockItems };
}

const STOCK_NOTE = 'Quantities on hand';
/** "2 items came in with their quantity on hand and value, 1000.00 in all. No journal entry was posted for them" */
const stockCameIn = (n: number, total: string | null) =>
  `${count(n, 'item')} came in with ${n === 1 ? 'its' : 'their'} quantity on hand and value${total === null ? '' : `, ${total} in all`}. ` +
  `No journal entry was posted for ${n === 1 ? 'it' : 'them'}`;

/**
 * How to change the item list without moving the inventory account. In Ironbooks every stock
 * adjustment also posts to the inventory account (inventoryOps.ts), so the adjustment alone moves
 * both and the gap stays: what it posts has to be reversed on the account, which the Trial Balance
 * set. `aim`: "To bring the item list to 1200.00".
 */
const stockAdvice = (aim: string) =>
  `${aim}, use Operations > Adjust inventory (Physical Count or Value Adjustment), then reverse what each adjustment posts to the inventory account ` +
  'with a journal entry against the same adjustment account (Accounting > Journal entries).';

/**
 * The items' stock came in from the lists file without a journal entry, because the Trial Balance
 * brings the inventory balance. Nothing else compares the two, and they can differ: the lists file
 * has the quantities of the day it was exported, the Trial Balance the balance of its own date (or
 * no inventory line at all). The ledger is right either way (it equals the Trial Balance), so this
 * never stops the conversion and is not a difference on the card. It is said, with both amounts,
 * in the "Quantities on hand" note, which the card shows under "Left out or worth a look".
 */
async function stockAgainstTrialBalance(
  tx: ServiceContext,
  lists: ImportCounts,
  preview: TbOpeningResult['preview'],
  stockItems: string[],
): Promise<void> {
  const note = lists.issues.find((i) => i.entity === 'list' && i.name === STOCK_NOTE);
  if (!note || !stockItems.length) return;
  const n = lists.openingStock?.unposted ?? stockItems.length;
  const total = Money.of(lists.openingStock?.value ?? 0);
  const said = stockCameIn(n, toAmountString(total));

  // The inventory account of each of those items: its own, else the company's Inventory Asset
  // account, as the item's stock postings choose it (qbImport.ts, assetIdForStock).
  const wanted = new Set(stockItems);
  const rows = (await tx.db.select({ name: items.name, assetAccountId: items.assetAccountId }).from(items).where(eq(items.companyId, tx.companyId))).filter(
    (r) => wanted.has(r.name),
  );
  const fallback = rows.some((r) => !r.assetAccountId) ? await systemAccountIdOrNull(tx, 'inventory_asset') : null;
  const ids = new Set(rows.map((r) => r.assetAccountId ?? fallback).filter((id): id is string => !!id));
  const chart = ids.size ? await tx.db.select({ id: accounts.id, code: accounts.code, name: accounts.name }).from(accounts).where(eq(accounts.companyId, tx.companyId)) : [];
  // What the Trial Balance has for those accounts. An account is named as bringing a balance only
  // when the Trial Balance has a line for it; the others are named as having none.
  const onTb = preview.lines.filter((l) => l.account && ids.has(l.account.id));
  const withLine = new Set(onTb.map((l) => l.account!.id));
  const namesOf = (keep: (id: string) => boolean) =>
    chart
      .filter((a) => ids.has(a.id) && keep(a.id))
      .map((a) => [a.code, a.name].filter(Boolean).join(' '))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const has = namesOf((id) => withLine.has(id)).join(' and ');
  const hasNot = namesOf((id) => !withLine.has(id)).join(' or ');
  if (!onTb.length) {
    note.message =
      `${said}. The Trial Balance has no line for ${hasNot || 'their inventory account'}: it brings none of that ${toAmountString(total)}. ` +
      `Check in QuickBooks which is right as of ${preview.asOf}. ${stockAdvice('To change the item list')}`;
    return;
  }
  const brought = onTb.reduce((s, l) => s.plus(l.balance), Money.zero());
  if (brought.equals(total)) {
    note.message = `${said}: the Trial Balance brings the same ${toAmountString(total)} in ${has}.${hasNot ? ` It has no line for ${hasNot}.` : ''}`;
    return;
  }
  const gap = total.minus(brought);
  note.message =
    `${said}. The Trial Balance brings ${toAmountString(brought)} in ${has} as of ${preview.asOf}${hasNot ? ` and has no line for ${hasNot}` : ''}: ` +
    `the item list is ${toAmountString(gap.abs())} ${gap.isNegative() ? 'lower' : 'higher'}. ` +
    `That is usual when the lists were exported on another day; the ${withLine.size === 1 ? 'account is' : 'accounts are'} right. ` +
    stockAdvice(`To bring the item list to ${toAmountString(brought)}`);
}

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
    // Items of the lists file that came in with stock, for the note that sets them beside the
    // Trial Balance once it is in.
    let stockItems: string[] = [];
    // Transactions the lists file itself posted (TRNS rows in a file made by hand), and its name.
    let listsPosted: { file: string; transactions: number } | undefined;
    for (const step of plan.steps) {
      const file = fileOf(step.file);
      const base = { key: step.key, label: step.label, file: step.file };
      if (step.key === 'lists') {
        // QuickBooks writes IIF in the Windows code page, not UTF-8: decoded as the import screens
        // do (lib/textDecode.ts), or every accented name ("Société") arrives as "�".
        const lists = await importIIF(tx, decodeText(file.bytes), listsOptions(plan.balancesAsOf));
        stockItems = tidyListsNotes(lists, plan.path).stockItems;
        if (lists.transactions) listsPosted = { file: step.file, transactions: lists.transactions };
        // Accounts the file has that the books already had (a new company's starter accounts)
        // are part of the chart that came over: count them, and say how many were new.
        const had = lists.issues.filter((i) => i.entity === 'account' && i.reason === 'duplicate').length;
        const chart = had ? `${count(lists.accounts + had, 'account')} (${lists.accounts} new, ${had} already there)` : count(lists.accounts, 'account');
        out.push({
          ...base,
          lists,
          // A lists file made by hand can carry transactions, which are posted: say so, or the
          // summary reads as lists only.
          summary: `${chart}, ${count(lists.customers, 'customer')}, ${count(lists.vendors, 'vendor')}, ${count(lists.items, 'item')}${
            lists.transactions ? `, ${count(lists.transactions, 'transaction')} posted` : ''
          }`,
        });
      } else if (step.key === 'opening') {
        // Only now is the chart the one the Trial Balance is matched to (the lists step just
        // brought it). Lines with no match are a question for the person, not a dead end: stop
        // here (everything rolls back) and hand back the lines and the chart to choose from.
        const preview = await previewTbOpening(tx, { file, accounts: opts.accounts, listsPosted });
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
        const opening = await runTbOpening(tx, { file, accounts: opts.accounts, listsPosted });
        const lists = out.find((s) => s.lists)?.lists;
        if (lists) await stockAgainstTrialBalance(tx, lists, opening.preview, stockItems);
        out.push({
          ...base,
          opening,
          summary: opening.posted ? `${count(opening.preview.toPost, 'account balance')} as of ${opening.preview.asOf}` : 'Already in the books: nothing to post',
        });
      } else if (step.key === 'history') {
        // The importer of the advanced screens, as it is: accounts the chart has (the lists step
        // just brought it) are posted to, the others are added; every transaction is rebuilt and
        // posted; then every account is proved against the ledger's own ending balances and the
        // Trial Balance (its references), or it saves nothing. It takes the import lock and opens
        // its own transaction: both are this conversion's already (importLock.ts, a savepoint).
        const refs = plan.files.filter((f) => (f.kind === 'trial-balance' || f.kind === 'account-list') && !f.notUsed).map((f) => fileOf(f.name));
        const history = await runGlImport(tx, {
          file: { name: file.name, data: b64(file.bytes) },
          references: refs.map((r) => ({ name: r.name, data: b64(r.bytes) })),
        });
        // What the import refuses it gives back with ok: false and nothing saved: stop the whole
        // conversion with its words. Its ways on (move the difference to suspense, keep entries
        // already in the books) are choices of the advanced screen, so say where they are.
        if (!history.ok) throw validation(`${step.file}: ${history.message} ${ADVANCED_GL}`);
        const lists = out.find((s) => s.lists)?.lists;
        const tbFile = refs.find((r) => plan.files.find((f) => f.name === r.name)?.kind === 'trial-balance');
        if (lists && tbFile) await stockAgainstTrialBalance(tx, lists, await previewTbOpening(tx, { file: tbFile }), stockItems);
        const c = history.counts;
        // A ledger "as of" a day (no From date) starts at the first transaction: no start to name.
        const start = plan.files.find((f) => f.name === step.file)?.dates.start;
        out.push({
          ...base,
          history,
          summary: `${count(c.entriesPosted, 'transaction')} ${start ? `from ${start} to` : 'through'} ${history.proof.asOf}${
            c.entriesAlreadyImported ? `, ${c.entriesAlreadyImported} already in the books` : ''
          }${c.accountsCreated ? `, ${count(c.accountsCreated, 'account')} added` : ''}${
            c.openingEntryPosted && start ? `, and the balances of ${dayBefore(start)} they start from` : ''
          }`,
        });
      } else {
        const side = step.key === 'open-invoices' ? 'ar' : 'ap';
        // QuickBooks' report has nothing open: nothing to bring. It stays a step so the report card
        // compares A/R (A/P) with the report's total, zero.
        if (!plan.files.find((f) => f.name === step.file)?.count) {
          out.push({ ...base, summary: `No ${side === 'ar' ? 'open invoices' : 'unpaid bills'} in the report: nothing to bring` });
          continue;
        }
        // allowOverGl: QuickBooks' own Open Invoices (Unpaid Bills) report can total more than A/R
        // (A/P) on its Trial Balance. Refusing left no way on (the advice was for the import
        // screens), so the documents come across as they are, the part the Trial Balance does not
        // hold stays in the conversion clearing account, and the report card shows the difference.
        const openItems = await importOpenItems(tx, { file: { name: file.name, data: b64(file.bytes) }, side, alreadyInGl: true, allowOverGl: true });
        const n = side === 'ar' ? openItems.invoices : openItems.bills;
        const over = openItems.overGl ? `; ${overGlNote(side, openItems.overGl)}` : '';
        out.push({
          ...base,
          openItems,
          summary: `${count(n, side === 'ar' ? 'invoice' : 'bill')}${openItems.credits ? `, ${count(openItems.credits, 'credit')}` : ''}${over}`,
        });
      }
    }
    return out;
  };
  try {
    // The import lock once, for the whole conversion, and before the transaction is opened: the
    // order every other import takes them in. Each step's own import takes the lock again, which
    // the holder may (importLock.ts). Taken step by step with the transaction already open,
    // another import could get the lock between two steps and wait for the database while the
    // conversion, holding the database, waited for the lock.
    const saved = await withImportLock(ctx, () =>
      inTransaction(ctx, async (tx) => {
        const steps = await work(tx);
        // Choices of account for Trial Balance lines belong to a start fresh, which posts the Trial
        // Balance line by line. In a full history the General Ledger import made the chart, so the
        // card matches the lines to it: a choice left over from a start fresh (the screen keeps it
        // when the person switches) would put a line on another account and show a false difference.
        const card = await buildReportCard(tx, { files, plan, steps, accounts: plan.path === 'full-history' ? undefined : opts.accounts });
        if (opts.rehearse) {
          // A rehearsal never commits, and the ledger's own checks (every entry balanced, nothing
          // on a non-posting account: drizzle/0017, 0025) wait for the commit. Make them now, so a
          // conversion that Convert would refuse is refused here too, with the same message
          // (inTransaction puts both into the same words).
          await tx.db.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
          throw new Rehearsal(steps, card);
        }
        const runId = await saveConversionRun(tx, { files, plan, steps, card });
        return { steps, card, runId };
      }),
    );
    return { plan, rehearsal: false, ...saved };
  } catch (err) {
    if (err instanceof Rehearsal) return { plan, rehearsal: true, steps: err.steps, card: err.card, runId: null };
    throw err;
  }
}
