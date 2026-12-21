/**
 * Conversion Assistant, phase 5: the report card (_vr_tmp/CONVERSION-ASSISTANT-PLAN.md).
 *
 * The proof that Ironbooks equals QuickBooks after a conversion, in the bookkeeper's terms:
 *
 *   - Trial Balance, line by line: what QuickBooks printed against what Ironbooks holds on that
 *     date. Any Ironbooks account with a balance QuickBooks did not list is a line too, so nothing
 *     can hide.
 *   - A/R and A/P: QuickBooks' Trial Balance amount and its Open Invoices / Unpaid Bills total
 *     against the Ironbooks account and the open documents behind it.
 *   - Bank and credit card balances (the lines people check first).
 *   - How many accounts, customers, vendors, items, employees, open invoices and bills there are,
 *     and anything the conversion left out, with the reason.
 *
 * buildReportCard runs inside the conversion's own transaction (run.ts), so a rehearsal shows the
 * same card the real run will save. The card is plain data with account numbers and names (no
 * ids): it is stored in conversion_runs and reads the same after a backup is restored.
 */
import { createHash } from 'node:crypto';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import type Decimal from 'decimal.js';
import { PDFDocument } from 'pdf-lib';
import { accounts, bills, conversionRuns, customers, employees, invoices, items, vendors } from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { buildReportPdf, type PdfCell, type ReportBrand } from '@/lib/export/reportPdf';
import { type ServiceContext, inTransaction, notFound, validation, writeAudit } from '../_base';
import { loadBrand } from '../branding';
import { getCompany } from '../company';
import { arApReconciliation, previewOpenItems } from '../openItemsImport';
import { fiscalYearStartFor } from '../reports';
import { balancesOn, laterActivityWarning, previewTbOpening } from './trialBalanceOpening';
import type { ConversionFile, ConversionPlan, ConversionStepResult } from './run';
import { reportCardChecks, reportCardLaterCount } from './reportCardChecks';

/** One account compared. Amounts are debit-positive: a credit balance has a minus sign. */
export interface ReportCardLine {
  /** The line as QuickBooks printed it; the Ironbooks account when QuickBooks has no such line. */
  label: string;
  /** The Ironbooks account it landed on ("10100 Checking"). */
  account: string;
  quickbooks: string;
  ironbooks: string;
  /** ironbooks minus quickbooks */
  difference: string;
}

/** A/R or A/P: the control account against the documents behind it. Amounts are positive when owed. */
export interface ReportCardSubledger {
  side: 'ar' | 'ap';
  title: string;
  /** 'Open Invoices' | 'Unpaid Bills' */
  reportName: string;
  /** What QuickBooks' Trial Balance shows on the A/R (A/P) accounts. */
  quickbooksTrialBalance: string;
  /** The total of QuickBooks' Open Invoices (Unpaid Bills) report; null when none was converted. */
  quickbooksReport: string | null;
  /** The Ironbooks A/R (A/P) account balance. */
  ironbooksAccount: string;
  /** The open invoices (bills) in Ironbooks, net of unapplied credits. */
  ironbooksDocuments: string;
  ties: boolean;
  /** What does not tie, in plain words; null when it does. */
  note: string | null;
}

/**
 * Entries dated after the card's date on one of the Trial Balance's accounts. The card compares
 * balances ON its date, so these are outside every check above: an account whose balance was
 * entered a second time with a later date ties on the card and is still wrong today.
 */
export interface ReportCardLater {
  /** The Ironbooks account ("10100 Checking"). */
  account: string;
  entries: number;
  /** The date of the first of them (YYYY-MM-DD). */
  firstDate: string;
  /** What they add to the account (debit-positive). */
  amount: string;
  /** The same, in plain words. */
  message: string;
}

export interface ReportCardCounts {
  accounts: number;
  customers: number;
  vendors: number;
  items: number;
  employees: number;
  openInvoices: number;
  openBills: number;
}

export interface ReportCard {
  version: 1;
  /** YYYY-MM-DD: the day the balances are compared on. */
  asOf: string;
  /** Every check ties to the penny. */
  matches: boolean;
  /** Each difference, in plain words. Empty when `matches`. */
  differences: string[];
  trialBalance: {
    lines: ReportCardLine[];
    quickbooksDebits: string;
    quickbooksCredits: string;
    ironbooksDebits: string;
    ironbooksCredits: string;
    /** Lines whose two amounts differ. */
    differences: number;
  };
  /** The bank and credit card lines of the Trial Balance. */
  banks: ReportCardLine[];
  receivables: ReportCardSubledger;
  payables: ReportCardSubledger;
  counts: ReportCardCounts;
  /** Anything a step left out or wants noticed. */
  skipped: Array<{ step: string; name: string; message: string }>;
  /**
   * Accounts with entries dated after `asOf` (not part of the comparison). Empty when there are
   * none; missing on a card saved before this was added.
   */
  later?: ReportCardLater[];
}

export interface ConversionRunFile {
  name: string;
  kind: string;
  label: string;
  sha256: string;
}

export interface ConversionRunSummary {
  id: string;
  path: string;
  balancesAsOf: string;
  matches: boolean;
  /**
   * How many accounts have entries dated after `balancesAsOf`, which the card does not compare
   * (0 for a run saved before the card listed them). A run that matches with any is marked in lists.
   */
  laterAccounts: number;
  createdAt: string;
  signedOffName: string | null;
  signedOffAt: string | null;
}

export interface ConversionRunRecord extends ConversionRunSummary {
  files: ConversionRunFile[];
  steps: Array<{ key: string; label: string; file: string; summary: string }>;
  card: ReportCard;
}

/**
 * The open invoices (bills) brought in total more than A/R (A/P) on the Trial Balance
 * (OpenItemsResult.overGl): in words, for the step's summary and the card.
 */
export function overGlNote(side: 'ar' | 'ap', overGl: string): string {
  const [docs, account] = side === 'ar' ? ['the open invoices', 'Accounts Receivable'] : ['the unpaid bills', 'Accounts Payable'];
  return `${docs} total ${overGl} more than ${account} on the Trial Balance (that ${overGl} is in the QB Conversion Clearing account)`;
}

const BANK_SUBTYPES = new Set(['checking', 'savings', 'credit_card']);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const accountLabel = (a: { code: string | null; name: string }) => [a.code, a.name].filter(Boolean).join(' ');

async function countOf(ctx: ServiceContext, table: typeof accounts | typeof customers | typeof vendors | typeof items | typeof employees) {
  const [row] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.companyId, ctx.companyId));
  return row?.n ?? 0;
}

async function openCount(ctx: ServiceContext, table: typeof invoices | typeof bills) {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(table)
    .where(and(eq(table.companyId, ctx.companyId), ne(table.status, 'void'), sql`${table.balanceDue} > 0`));
  return row?.n ?? 0;
}

/**
 * A full-history conversion keeps every year's income and expenses on their own accounts, as
 * Ironbooks does. QuickBooks' Trial Balance shows them for the fiscal year to date only, with the
 * earlier years' net income in Retained Earnings, without posting anything (Ironbooks' own Balance
 * Sheet folds them the same way: reports.ts). So a General Ledger of several years is compared
 * with the books read that way, as the General Ledger import's own proof reads them
 * (qbGlImport.ts, trialBalanceView). With nothing before the fiscal year it changes nothing.
 *
 * Retained Earnings is the equity account with that detail type or that name, the one the Trial
 * Balance lists first. Without one the balances stay as they are, and any difference shows.
 */
async function asQuickBooksPrintsIt(
  ctx: ServiceContext,
  asOf: string,
  held: Map<string, Decimal>,
  chart: Array<{ id: string; name: string; type: string; subtype: string }>,
  preview: { lines: Array<{ account: { id: string } | null }> },
): Promise<Map<string, Decimal>> {
  const fyStart = await fiscalYearStartFor(ctx, new Date(`${asOf}T00:00:00.000Z`));
  const lastDayBefore = new Date(fyStart.getTime() - 86_400_000).toISOString().slice(0, 10);
  const typeOf = new Map(chart.map((a) => [a.id, a.type]));
  const isPnl = (id: string) => typeOf.get(id) === 'revenue' || typeOf.get(id) === 'expense';
  const out = new Map(held);
  let net = Money.zero();
  for (const [id, bal] of await balancesOn(ctx, lastDayBefore)) {
    if (!isPnl(id) || bal.isZero()) continue;
    out.set(id, (out.get(id) ?? Money.zero()).minus(bal));
    net = net.plus(bal);
  }
  if (net.isZero()) return out;
  const onTb = new Set(preview.lines.map((l) => l.account?.id).filter((id): id is string => !!id));
  const retained = chart
    .filter((a) => a.type === 'equity' && (a.subtype === 'retained_earnings' || /^retained earnings$/i.test(a.name.trim())))
    .sort((a, b) => Number(onTb.has(b.id)) - Number(onTb.has(a.id)))[0];
  if (!retained) return held;
  out.set(retained.id, (out.get(retained.id) ?? Money.zero()).plus(net));
  return out;
}

/**
 * Compare the books with the QuickBooks files of a conversion. Reads only. Call it after the
 * steps ran (inside their transaction): before that every line shows a difference.
 */
export async function buildReportCard(
  ctx: ServiceContext,
  input: { files: ConversionFile[]; plan: ConversionPlan; steps?: ConversionStepResult[]; accounts?: Record<string, string> },
): Promise<ReportCard> {
  const fileOf = (key: string) => {
    const step = input.plan.steps.find((s) => s.key === key);
    return step ? (input.files.find((f) => f.name === step.file) ?? null) : null;
  };
  // Starting fresh the Trial Balance is a step (the opening entry); in a full history it is the
  // check the General Ledger was proved against, among the plan's files.
  const tbIdentified = input.plan.files.find((f) => f.kind === 'trial-balance' && !f.notUsed);
  const tbFile = fileOf('opening') ?? (tbIdentified ? (input.files.find((f) => f.name === tbIdentified.name) ?? null) : null);
  if (!tbFile) throw validation('The report card needs the Trial Balance the conversion was made from.');
  const preview = await previewTbOpening(ctx, { file: tbFile, accounts: input.accounts });
  const asOf = preview.asOf;
  const differences: string[] = [];

  const chart = await ctx.db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type, subtype: accounts.subtype })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
  const chartById = new Map(chart.map((a) => [a.id, a]));
  const ledger = await balancesOn(ctx, asOf);
  const held = input.plan.path === 'full-history' ? await asQuickBooksPrintsIt(ctx, asOf, ledger, chart, preview) : ledger;

  // ---- Trial Balance, one line per Ironbooks account (several QuickBooks lines can share one) ----
  interface Group {
    labels: string[];
    accountId: string | null;
    qb: Decimal;
  }
  const groups: Group[] = [];
  const groupOf = new Map<string, Group>();
  for (const l of preview.lines) {
    if (!l.account) {
      groups.push({ labels: [l.label], accountId: null, qb: Money.of(l.balance) });
      continue;
    }
    const g = groupOf.get(l.account.id);
    if (g) {
      g.labels.push(l.label);
      g.qb = g.qb.plus(l.balance);
    } else {
      const made: Group = { labels: [l.label], accountId: l.account.id, qb: Money.of(l.balance) };
      groupOf.set(l.account.id, made);
      groups.push(made);
    }
  }
  // Ironbooks balances QuickBooks did not list (a leftover in the conversion clearing account, say).
  for (const [id, bal] of held) {
    if (groupOf.has(id) || bal.isZero()) continue;
    const a = chartById.get(id);
    groups.push({ labels: [a ? `${accountLabel(a)} (not on the QuickBooks Trial Balance)` : 'An account not on the QuickBooks Trial Balance'], accountId: id, qb: Money.zero() });
    groupOf.set(id, groups[groups.length - 1]);
  }

  let qbDr = Money.zero();
  let qbCr = Money.zero();
  let ibDr = Money.zero();
  let ibCr = Money.zero();
  let arTb = Money.zero();
  let apTb = Money.zero();
  // The Ironbooks A/R and A/P accounts on the same day as everything else on the card.
  let arHeld = Money.zero();
  let apHeld = Money.zero();
  const lines: ReportCardLine[] = [];
  const banks: ReportCardLine[] = [];
  for (const g of groups) {
    const a = g.accountId ? chartById.get(g.accountId) : undefined;
    const ib = g.accountId ? (held.get(g.accountId) ?? Money.zero()) : Money.zero();
    const diff = ib.minus(g.qb);
    const line: ReportCardLine = {
      label: g.labels.join(' + '),
      account: a ? accountLabel(a) : 'No account chosen',
      quickbooks: toAmountString(g.qb),
      ironbooks: toAmountString(ib),
      difference: toAmountString(diff),
    };
    lines.push(line);
    if (g.qb.isPositive()) qbDr = qbDr.plus(g.qb);
    else qbCr = qbCr.plus(g.qb.negated());
    if (ib.isPositive()) ibDr = ibDr.plus(ib);
    else ibCr = ibCr.plus(ib.negated());
    if (a && BANK_SUBTYPES.has(a.subtype)) banks.push(line);
    if (a?.subtype === 'accounts_receivable') {
      arTb = arTb.plus(g.qb);
      arHeld = arHeld.plus(ib);
    }
    if (a?.subtype === 'accounts_payable') {
      apTb = apTb.plus(g.qb.negated());
      apHeld = apHeld.plus(ib.negated());
    }
    if (!diff.isZero()) {
      differences.push(`${line.label}: QuickBooks ${line.quickbooks}, Ironbooks ${line.ironbooks} (${line.account}), a difference of ${line.difference}.`);
    }
  }
  const tbDifferences = lines.filter((l) => !Money.isZero(l.difference)).length;

  // ---- A/R and A/P against the documents behind them ----
  // Both sides of each check are as of the Trial Balance date, like the lines above. The open
  // documents: the aging on that date. The account: its balance on that date (arHeld / apHeld;
  // the reconciliation's own account total is the balance today, whatever date it is given). An
  // invoice or bill dated after the conversion date is then in neither figure, where before it was
  // in both and showed as a difference from QuickBooks.
  const recon = await arApReconciliation(ctx, new Date(`${asOf}T00:00:00.000Z`));
  const subledger = async (side: 'ar' | 'ap'): Promise<ReportCardSubledger> => {
    const title = side === 'ar' ? 'Accounts receivable' : 'Accounts payable';
    const reportName = side === 'ar' ? 'Open Invoices' : 'Unpaid Bills';
    const docs = side === 'ar' ? 'open invoices' : 'unpaid bills';
    const file = fileOf(side === 'ar' ? 'open-invoices' : 'unpaid-bills');
    const report = file ? Money.of((await previewOpenItems(ctx, { file: { name: file.name, data: b64(file.bytes) }, side })).totals.net) : null;
    const tb = side === 'ar' ? arTb : apTb;
    const account = side === 'ar' ? arHeld : apHeld;
    const documents = Money.of(recon[side].aging);
    const notes: string[] = [];
    if (!account.equals(tb)) {
      notes.push(`The ${title.toLowerCase()} account holds ${toAmountString(account)}; QuickBooks' Trial Balance shows ${toAmountString(tb)}.`);
    }
    if (report === null) {
      if (!account.equals(documents)) {
        notes.push(
          `No ${reportName} report was converted, so the balance of ${toAmountString(account)} has ${toAmountString(documents)} of ${docs} behind it. Add the report and convert again, or enter them by hand.`,
        );
      }
    } else {
      if (!report.equals(tb)) {
        notes.push(
          `In QuickBooks itself the ${reportName} report (${toAmountString(report)}) does not equal the Trial Balance (${toAmountString(tb)}): the difference of ${toAmountString(tb.minus(report))} came across as it is. Look for journal entries posted straight to ${title.toLowerCase()} in QuickBooks.`,
        );
      }
      if (!documents.equals(report)) {
        notes.push(`Ironbooks has ${toAmountString(documents)} of ${docs}; the QuickBooks ${reportName} report totals ${toAmountString(report)}.`);
      }
    }
    for (const n of notes) differences.push(`${title}: ${n}`);
    return {
      side,
      title,
      reportName,
      quickbooksTrialBalance: toAmountString(tb),
      quickbooksReport: report === null ? null : toAmountString(report),
      ironbooksAccount: toAmountString(account),
      ironbooksDocuments: toAmountString(documents),
      ties: notes.length === 0,
      note: notes.length ? notes.join(' ') : null,
    };
  };
  const receivables = await subledger('ar');
  const payables = await subledger('ap');

  const counts: ReportCardCounts = {
    accounts: await countOf(ctx, accounts),
    customers: await countOf(ctx, customers),
    vendors: await countOf(ctx, vendors),
    items: await countOf(ctx, items),
    employees: await countOf(ctx, employees),
    openInvoices: await openCount(ctx, invoices),
    openBills: await openCount(ctx, bills),
  };

  const skipped: ReportCard['skipped'] = [];
  for (const s of input.steps ?? []) {
    // A record the books already had is not left out: one line says how many, not one line each
    // (a new company's starter accounts that the QuickBooks chart also has would fill the card).
    const already = new Map<string, number>();
    for (const i of [...(s.lists?.issues ?? []), ...(s.openItems?.issues ?? [])]) {
      if (i.reason === 'duplicate') already.set(i.entity, (already.get(i.entity) ?? 0) + 1);
      else skipped.push({ step: s.label, name: i.name, message: i.message });
    }
    if (already.size) {
      const what = [...already].map(([entity, n]) => `${n} ${entity}${n === 1 ? '' : entity === 'class' ? 'es' : 's'}`).join(', ');
      skipped.push({ step: s.label, name: '', message: `Already in Ironbooks, so not added a second time: ${what}.` });
    }
    // A section of the lists file that Ironbooks reads but does not bring in (qbImport.ts
    // IIF_LIST_REGISTRY: no table for it yet). Only the Import from QuickBooks screen named it, so
    // a conversion dropped it without a word.
    for (const d of s.lists?.deferred ?? []) {
      skipped.push({
        step: s.label,
        name: d.label,
        message: `Read from the file, not added: ${d.count} ${d.count === 1 ? 'row' : 'rows'}. ${d.note || 'Ironbooks does not bring this list over yet.'}`,
      });
    }
    // Full history: what the General Ledger import wants noticed (an account number already taken,
    // a sub-account put at the top level, …), and any transaction it could not rebuild.
    for (const w of s.history?.warnings ?? []) skipped.push({ step: s.label, name: '', message: w });
    const review = s.history?.review.length ?? 0;
    if (review) {
      skipped.push({
        step: s.label,
        name: '',
        message: `${review} ${review === 1 ? 'transaction' : 'transactions'} of the General Ledger could not be rebuilt into a balanced entry and ${review === 1 ? 'was' : 'were'} not posted.`,
      });
    }
    // The conversion went on although the documents total more than the Trial Balance holds
    // (run.ts, allowOverGl): say where the rest is. The amounts are in the A/R (A/P) checks above.
    if (s.openItems?.overGl) {
      const note = overGlNote(s.openItems.side, s.openItems.overGl);
      skipped.push({
        step: s.label,
        name: '',
        message: `${note[0].toUpperCase()}${note.slice(1)}. Find out in QuickBooks which of the two is right, then correct it here.`,
      });
    }
  }

  // Entries dated after the conversion date on these accounts. Not a difference (the books do
  // equal QuickBooks on that date, and work entered since the cut-over belongs there), but shown
  // with the verdict: a balance that was also entered with a later date is counted twice today.
  const later: ReportCardLater[] = preview.later.map((l) => ({
    account: accountLabel(l.account),
    entries: l.entries,
    firstDate: l.firstDate,
    amount: l.amount,
    message: laterActivityWarning(l, asOf),
  }));

  return {
    version: 1,
    asOf,
    matches: differences.length === 0,
    differences,
    trialBalance: {
      lines,
      quickbooksDebits: toAmountString(qbDr),
      quickbooksCredits: toAmountString(qbCr),
      ironbooksDebits: toAmountString(ibDr),
      ironbooksCredits: toAmountString(ibCr),
      differences: tbDifferences,
    },
    banks,
    receivables,
    payables,
    counts,
    skipped,
    later,
  };
}

// ---------------------------------------------------------------------------
// Saved runs
// ---------------------------------------------------------------------------

type Row = typeof conversionRuns.$inferSelect;

const summaryOf = (r: Row): ConversionRunSummary => ({
  id: r.id,
  path: r.path,
  balancesAsOf: r.balancesAsOf,
  matches: r.matches,
  laterAccounts: reportCardLaterCount(r.card as unknown as ReportCard),
  createdAt: r.createdAt.toISOString(),
  signedOffName: r.signedOffName,
  signedOffAt: r.signedOffAt ? r.signedOffAt.toISOString() : null,
});

const recordOf = (r: Row): ConversionRunRecord => ({
  ...summaryOf(r),
  files: r.files,
  steps: r.steps,
  card: r.card as unknown as ReportCard,
});

/** Keep a finished conversion and its report card. Call inside the conversion's transaction. */
export async function saveConversionRun(
  ctx: ServiceContext,
  input: { files: ConversionFile[]; plan: ConversionPlan; steps: ConversionStepResult[]; card: ReportCard },
): Promise<string> {
  const files: ConversionRunFile[] = input.plan.files.map((f) => {
    const src = input.files.find((x) => x.name === f.name);
    return { name: f.name, kind: f.kind, label: f.label, sha256: src ? createHash('sha256').update(src.bytes).digest('hex') : '' };
  });
  const [row] = await ctx.db
    .insert(conversionRuns)
    .values({
      companyId: ctx.companyId,
      path: input.plan.path,
      balancesAsOf: input.card.asOf,
      matches: input.card.matches,
      files,
      steps: input.steps.map((s) => ({ key: s.key, label: s.label, file: s.file, summary: s.summary })),
      card: input.card as unknown as Record<string, unknown>,
      createdBy: ctx.userId,
    })
    .returning({ id: conversionRuns.id });
  await writeAudit(ctx, {
    action: 'create',
    entityType: 'conversion_run',
    entityId: row.id,
    newValues: { path: input.plan.path, balancesAsOf: input.card.asOf, matches: input.card.matches, files: files.map((f) => f.name) },
  });
  return row.id;
}

/** Past conversions of this company, newest first. */
export async function listConversionRuns(ctx: ServiceContext): Promise<ConversionRunSummary[]> {
  const rows = await ctx.db
    .select()
    .from(conversionRuns)
    .where(eq(conversionRuns.companyId, ctx.companyId))
    .orderBy(desc(conversionRuns.createdAt));
  return rows.map(summaryOf);
}

export async function getConversionRun(ctx: ServiceContext, id: string): Promise<ConversionRunRecord> {
  const [row] = await ctx.db
    .select()
    .from(conversionRuns)
    .where(and(eq(conversionRuns.id, id), eq(conversionRuns.companyId, ctx.companyId)));
  if (!row) throw notFound('Conversion report card');
  return recordOf(row);
}

/** "Reviewed by ___": the person who checked the card against QuickBooks puts their name to it. */
export async function signOffConversionRun(ctx: ServiceContext, id: string, name: string): Promise<ConversionRunRecord> {
  const who = name.replace(/\s+/g, ' ').trim();
  if (!who) throw validation('Type the name of the person who reviewed the report card.');
  if (who.length > 120) throw validation('That name is too long (120 characters at most).');
  return inTransaction(ctx, async (tx) => {
    const before = await getConversionRun(tx, id);
    const [row] = await tx.db
      .update(conversionRuns)
      .set({ signedOffName: who, signedOffAt: new Date() })
      .where(and(eq(conversionRuns.id, id), eq(conversionRuns.companyId, tx.companyId)))
      .returning();
    await writeAudit(tx, {
      action: 'update',
      entityType: 'conversion_run',
      entityId: id,
      oldValues: { signedOffName: before.signedOffName, signedOffAt: before.signedOffAt },
      newValues: { signedOffName: who },
    });
    return recordOf(row);
  });
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

const day = (iso: string) => iso.slice(0, 10);
const tick = (ok: boolean) => (ok ? 'Matches' : 'DIFFERENT');
/** '-1894.1' → '-1,894.10' (text in, text out: no floating point). */
const amount = (v: string) => {
  const [whole, cents = '00'] = toAmountString(v).split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${cents}`;
};
/** Break a sentence into lines of at most `width` characters, at spaces. */
export function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) out.push(line);
  return out.length ? out : [''];
}

/** The report card as a PDF: the checks and counts first, then the Trial Balance line by line. */
export async function conversionReportCardPdf(ctx: ServiceContext, id: string): Promise<{ bytes: Uint8Array; filename: string }> {
  const run = await getConversionRun(ctx, id);
  const company = await getCompany(ctx);
  return renderReportCardPdf(run, { companyName: company.name, brand: await loadBrand(ctx) });
}

/** The PDF of a saved run (pure: no database). */
export async function renderReportCardPdf(
  run: ConversionRunRecord,
  opts: { companyName: string; brand?: ReportBrand | null },
): Promise<{ bytes: Uint8Array; filename: string }> {
  const card = run.card;
  const company = { name: opts.companyName };
  const brand = opts.brand ?? null;
  const title = 'QuickBooks Conversion Report Card';
  // The renderer prints one line per cell and cuts what does not fit: every row here is short, and
  // long sentences (the differences) are wrapped into rows of their own further down.
  const reviewed = run.signedOffName
    ? `Reviewed by ${run.signedOffName} on ${day(run.signedOffAt ?? '')}`
    : 'Reviewed by ______________________________ on ______________';
  // "To the penny" only when nothing is left out of the comparison (reportCardVerdict, the screen's
  // wording). What is left out has a line of its own under the verdict: a cell prints one line.
  const later = card.later ?? [];
  const verdict = card.matches
    ? later.length
      ? `Ironbooks matches QuickBooks as of ${card.asOf}.`
      : 'Ironbooks matches QuickBooks to the penny.'
    : `${card.differences.length} ${card.differences.length === 1 ? 'difference' : 'differences'} between Ironbooks and QuickBooks: see the last page.`;
  const laterNote = later.length
    ? `Not compared: ${later.length} ${later.length === 1 ? 'account has' : 'accounts have'} entries dated after ${card.asOf}. See the last page.`
    : null;

  const tb = card.trialBalance;
  const c = card.counts;
  const checks: PdfCell[][] = [
    ...reportCardChecks(card).map((k): PdfCell[] => [k.label, k.quickbooks === null ? (k.quickbooksNote ?? '') : amount(k.quickbooks), k.ironbooks === null ? '' : amount(k.ironbooks), tick(k.ok)]),
    ['', '', '', ''],
    ['In the books: accounts', '', c.accounts, ''],
    ['In the books: customers', '', c.customers, ''],
    ['In the books: vendors', '', c.vendors, ''],
    ['In the books: items', '', c.items, ''],
    ['In the books: employees', '', c.employees, ''],
    ['In the books: open invoices', '', c.openInvoices, ''],
    ['In the books: unpaid bills', '', c.openBills, ''],
  ];
  const parts: Uint8Array[] = [];
  parts.push(
    await buildReportPdf({
      title,
      company: company.name,
      brand,
      subtitle: `Balances as of ${card.asOf}. Converted ${day(run.createdAt)}.`,
      columns: [{ header: 'Check' }, { header: 'QuickBooks', numeric: true }, { header: 'Ironbooks', numeric: true }, { header: 'Result' }],
      rows: checks,
      totals: [
        [verdict, '', '', ''],
        ...(laterNote ? [[laterNote, '', '', ''] as PdfCell[]] : []),
        ['', '', '', ''],
        [reviewed, '', '', ''],
      ],
      landscape: true,
    }),
  );
  parts.push(
    await buildReportPdf({
      title: `${title}: Trial Balance`,
      company: company.name,
      brand,
      subtitle: `As of ${card.asOf}. A credit balance has a minus sign.`,
      columns: [
        { header: 'QuickBooks line' },
        { header: 'Ironbooks account' },
        { header: 'QuickBooks', numeric: true },
        { header: 'Ironbooks', numeric: true },
        { header: 'Difference', numeric: true },
      ],
      rows: tb.lines.map((l) => [l.label, l.account, amount(l.quickbooks), amount(l.ironbooks), Money.isZero(l.difference) ? '' : amount(l.difference)]),
      totals: [
        ['Total debits', '', amount(tb.quickbooksDebits), amount(tb.ironbooksDebits), ''],
        ['Total credits', '', amount(tb.quickbooksCredits), amount(tb.ironbooksCredits), ''],
      ],
      landscape: true,
    }),
  );
  const remark = (where: string, what: string): PdfCell[][] => wrapText(what, 125).map((text, i) => [i === 0 ? where : '', text]);
  const remarks: PdfCell[][] = [
    ...card.differences.flatMap((d) => remark('Difference', d)),
    ...later.flatMap((l) => remark(`After ${card.asOf}`, l.message)),
    ...card.skipped.flatMap((s) => remark(s.step, s.name ? `${s.name}: ${s.message}` : s.message)),
  ];
  if (remarks.length) {
    parts.push(
      await buildReportPdf({
        title: `${title}: differences and notes`,
        company: company.name,
        brand,
        subtitle: `As of ${card.asOf}.`,
        columns: [{ header: 'Where' }, { header: 'What' }],
        rows: remarks,
        landscape: true,
      }),
    );
  }
  const pack = await PDFDocument.create();
  pack.setTitle(`${company.name} - ${title} - ${card.asOf}`);
  pack.setProducer('Ironbooks');
  pack.setCreator('Ironbooks Conversion Assistant');
  for (const bytes of parts) {
    const doc = await PDFDocument.load(bytes);
    for (const p of await pack.copyPages(doc, doc.getPageIndices())) pack.addPage(p);
  }
  return { bytes: await pack.save(), filename: `conversion-report-card-${card.asOf}.pdf` };
}
