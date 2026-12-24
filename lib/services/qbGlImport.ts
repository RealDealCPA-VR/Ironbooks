/**
 * QuickBooks General Ledger migration — brings a QB Desktop General Ledger report (Excel .xlsx,
 * CSV, or PDF) into the company file AS PART OF THE RECORD, reconciled to the penny.
 *
 *   previewGlImport()  parse + analyse (qbGlParse.ts) and suggest how each QB account maps onto
 *                      the chart of accounts (existing account by number/name, or create new).
 *   runGlImport()      in ONE database transaction: create accounts (numbers + 'Parent:Child'
 *                      hierarchy), classes, customers/vendors/employees; post the opening
 *                      balances as one entry dated the day before the period; post every
 *                      rebuilt transaction through postJournalEntry with sourceRef
 *                      'qbgl:<hash>:<n>' (re-importing the same report posts nothing new); then
 *                      prove the result: every mapped account's imported balance as of the period
 *                      end must equal the report's ending balance (and the optional QB Trial
 *                      Balance), and the ledger's debits must equal its credits. Any difference
 *                      rolls the whole transaction back — unless the user explicitly accepted
 *                      posting the variance to a 'QB Import Suspense' account for review.
 *                      `dryRun` performs the exact same work and always rolls back.
 *   listGlImports()    past imports with their stored proof (qb_gl_imports).
 *
 * Nothing is ever forced: transactions whose lines can't be matched into a balanced entry are
 * returned for review and never posted; they show up in the proof as differences.
 */
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, like, lte, sql } from 'drizzle-orm';
import type Decimal from 'decimal.js';
import {
  accounts,
  classes as classesTable,
  customers as customersTable,
  employees as employeesTable,
  journalEntries,
  journalEntryLines,
  qbGlImports,
  vendors as vendorsTable,
} from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { qbAccountTypeLabel } from '@/lib/accountTypes';
import { withPlannerStats } from '@/lib/db/plannerStats';
import { type ServiceContext, ServiceError, inTransaction, validation, writeAudit } from './_base';
import { retrainModel } from './aiCategorizer';
import { ruleOffers } from './bankRules';
import { createAccount } from './accounts';
import { createCustomer } from './customers';
import { createClass } from './dimensions';
import { createEmployee } from './payroll';
import { postJournalEntry, type PostingLine } from './posting';
import { createVendor } from './vendors';
import { fiscalYearStartFor } from './reports';
import { controlSideOfAccount, customerKey, customerKeyIndex, loadQbNameResolver, type QbNameRole } from './qbNameResolver';
import { loadGrid } from './qbGlFiles';
import { dataExceptionMessage, isDataException } from './qbImportErrors';
import { withImportLock } from './importLock';
import {
  QB_ACCOUNT_TYPES,
  analyzeGl,
  dayBefore,
  parseGlSheets,
  parseReferenceIif,
  parseReferenceSheets,
  toBookkeeperType,
  type GlAccountView,
  type GlAnalysis,
  type GlReviewItem,
  type GlTxn,
  type QbAccountType,
  type ReferenceData,
} from './qbGlParse';

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export interface GlUploadFile {
  name: string;
  /** File bytes, base64-encoded. */
  data: string;
}

export interface GlAccountChoice {
  qbType?: QbAccountType;
  /** 'new' to create the account, or the id of an existing account to post into. */
  mapTo?: string;
}

export interface GlImportInput {
  file: GlUploadFile;
  /** Optional QB Account List / Trial Balance / IIF chart exports. */
  references?: GlUploadFile[];
  periodStart?: string | null;
  periodEnd?: string | null;
  accounts?: Record<string, GlAccountChoice>;
  /** Post any difference to 'QB Import Suspense' instead of rolling back. */
  acceptVariance?: boolean;
  /**
   * The user confirmed importing although accounts this report posts to already hold entries
   * that did not come from a General Ledger import (IIF opening balances, setup-interview
   * balances, manual entries…). Without it such an import is rolled back: those balances would
   * be counted twice.
   */
  acceptExistingEntries?: boolean;
}

/** Entries already in an account the GL import posts to that did not come from a GL import. */
export interface GlExistingEntries {
  accountId: string;
  code: string;
  name: string;
  /** Net of those entries, debit-positive. */
  balance: string;
  sources: { source: string; label: string; entries: number; amount: string }[];
}

/** Human label for a journal entry's sourceRef prefix. */
function sourceLabel(prefix: string | null): string {
  switch (prefix) {
    case 'account':
      return 'account opening balance (IIF list import or New Account)';
    case 'setup-opening':
      return 'setup interview opening balance';
    case 'iif':
      return 'IIF transaction import';
    case 'item':
      return 'item quantity on hand / inventory';
    case 'qbopen-offset':
      return 'open invoices / bills import';
    case null:
    case '':
    case 'manual':
    case 'journal_line':
      return 'manual journal entry';
    default:
      return `${prefix.replace(/_/g, ' ')} transactions`;
  }
}

/**
 * Posted entries (any date) in `accountIds` that did not come from a General Ledger import,
 * grouped by account and by source. Accounts whose such entries net to zero are left out.
 */
export async function nonGlEntriesIn(ctx: ServiceContext, accountIds: string[]): Promise<GlExistingEntries[]> {
  const ids = [...new Set(accountIds)];
  if (!ids.length) return [];
  const prefix = sql<string | null>`split_part(${journalEntries.sourceRef}, ':', 1)`;
  const rows: { accountId: string; prefix: string | null; n: number; dr: string; cr: string }[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    rows.push(
      ...(await ctx.db
        .select({
          accountId: journalEntryLines.accountId,
          prefix,
          n: sql<number>`count(DISTINCT ${journalEntries.id})::int`,
          dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
          cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
        })
        .from(journalEntryLines)
        .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
        .where(
          and(
            eq(journalEntries.companyId, ctx.companyId),
            eq(journalEntries.status, 'posted'),
            inArray(journalEntryLines.accountId, chunk),
            sql`(${journalEntries.sourceRef} IS NULL OR ${journalEntries.sourceRef} NOT LIKE 'qbgl:%')`,
          ),
        )
        .groupBy(journalEntryLines.accountId, prefix)),
    );
  }
  if (!rows.length) return [];
  const acctRows = await ctx.db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, [...new Set(rows.map((r) => r.accountId))])));
  const acct = new Map(acctRows.map((a) => [a.id, a]));
  const byAccount = new Map<string, GlExistingEntries & { net: Decimal }>();
  for (const r of rows) {
    const amt = Money.of(r.dr).minus(Money.of(r.cr));
    const a = acct.get(r.accountId);
    const cur = byAccount.get(r.accountId) ?? {
      accountId: r.accountId,
      code: a?.code ?? '',
      name: a?.name ?? '',
      balance: '0.00',
      sources: [],
      net: Money.zero(),
    };
    cur.net = cur.net.plus(amt);
    const src = r.prefix || 'manual';
    const label = sourceLabel(r.prefix || null);
    const same = cur.sources.find((s) => s.label === label);
    if (same) {
      same.entries += r.n;
      same.amount = toAmountString(Money.of(same.amount).plus(amt));
    } else {
      cur.sources.push({ source: src, label, entries: r.n, amount: toAmountString(amt) });
    }
    byAccount.set(r.accountId, cur);
  }
  return [...byAccount.values()]
    .filter((a) => !a.net.isZero())
    .map(({ net, ...a }) => ({ ...a, balance: toAmountString(net) }))
    .sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true }));
}

/** One sentence listing the accounts and where their non-GL entries came from. */
export function describeExistingEntries(list: GlExistingEntries[], max = 8): string {
  return `${list
    .slice(0, max)
    .map((a) => `${a.code} ${a.name} ${a.balance} (${a.sources.map((s) => `${s.label}: ${s.amount}`).join(', ')})`)
    .join('; ')}${list.length > max ? `; and ${list.length - max} more` : ''}`;
}

/** Max decoded size per file (the app is local; this only guards against mistakes). */
const MAX_FILE_BYTES = 60 * 1024 * 1024;

function decodeFile(f: GlUploadFile): Uint8Array {
  if (!f || typeof f.data !== 'string' || !f.data) throw validation(`File "${f?.name ?? ''}" is empty.`);
  const buf = Buffer.from(f.data.replace(/^data:[^,]*,/, ''), 'base64');
  if (!buf.length) throw validation(`File "${f.name}" is empty.`);
  if (buf.length > MAX_FILE_BYTES) throw validation(`File "${f.name}" is larger than 60 MB.`);
  return new Uint8Array(buf);
}

/** Read the GL report and the optional reference files. */
export async function loadGlSources(
  input: Pick<GlImportInput, 'file' | 'references'>,
): Promise<{
  report: ReturnType<typeof parseGlSheets>;
  reference: ReferenceData | null;
  format: string;
  /** The file is Ironbooks' own ledger workbook (lib/services/shareableLedger.ts), not a QuickBooks report. */
  ironbooksLedger: boolean;
}> {
  const glBytes = decodeFile(input.file);
  const gl = await loadGrid(glBytes, input.file.name);
  if (gl.kind === 'iif') {
    throw validation(
      'This is an IIF file. IIF lists go in step 1 ("Lists"). For the General Ledger, export the GL report to Excel, CSV, or PDF.',
    );
  }
  const report = parseGlSheets(gl.sheets);

  let reference: ReferenceData | null = null;
  for (const ref of input.references ?? []) {
    const bytes = decodeFile(ref);
    const loaded = await loadGrid(bytes, ref.name, (cells) => {
      const s = new Set(cells.map((c) => c.trim().toLowerCase()));
      return (s.has('account') && s.has('type')) || (s.has('debit') && s.has('credit'));
    });
    const parsed = loaded.kind === 'iif' ? parseReferenceIif(loaded.text ?? '') : parseReferenceSheets(loaded.sheets);
    // Merge several references (e.g. Account List for types + Trial Balance for balances).
    if (!reference) reference = parsed;
    else {
      reference = {
        kind: reference.kind === 'trial-balance' || parsed.kind === 'trial-balance' ? 'trial-balance' : reference.kind,
        asOf: reference.asOf ?? parsed.asOf,
        accounts: [...reference.accounts, ...parsed.accounts],
      };
    }
  }
  return { report, reference, format: gl.kind, ironbooksLedger: gl.sheets.some((s) => s.ironbooksLedger === true) };
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

export interface ExistingAccount {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
  parentId: string | null;
}

export interface GlPreviewAccount extends GlAccountView {
  bkType: string;
  bkSubtype: string;
  /** Suggested existing account (same number+name, or same name and type). */
  match: { accountId: string; code: string; name: string; reason: string } | null;
  /** Effective choice: 'new' or an existing account id. */
  mapTo: string;
}

export interface GlPreview {
  format: string;
  meta: GlAnalysis['meta'];
  accounts: GlPreviewAccount[];
  totals: GlAnalysis['totals'];
  stats: GlAnalysis['stats'];
  review: GlReviewItem[];
  names: { customers: number; vendors: number; employees: number; other: number; list: GlAnalysis['names'] };
  classes: string[];
  reference: GlAnalysis['reference'];
  tbUnmatched: GlAnalysis['tbUnmatched'];
  errors: string[];
  warnings: string[];
  existingAccounts: ExistingAccount[];
  qbTypes: readonly string[];
  /** Posted entries already in the file that did NOT come from a GL import. */
  otherPostedEntries: number;
  /** Rebuilt transactions already imported earlier (their sourceRef, or one 1.8.13 gave them, is in the books). */
  alreadyImported: number;
  /**
   * Existing accounts this report is mapped onto that already hold entries which did not come
   * from a General Ledger import (IIF opening balances, setup interview, manual…). Importing
   * needs `acceptExistingEntries`: those balances would otherwise be counted twice.
   */
  existingEntries: GlExistingEntries[];
}

export async function loadExistingAccounts(ctx: ServiceContext): Promise<ExistingAccount[]> {
  const rows = await ctx.db
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      type: accounts.type,
      subtype: accounts.subtype,
      parentId: accounts.parentId,
    })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
  return rows.map((r) => ({ ...r, type: String(r.type), subtype: String(r.subtype) }));
}

/** Comparable account name: lowercase Unicode words, no separators ('Payroll · Wages' = 'payroll wages', '現金' = '現金'). */
function nameKey(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}&]+/gu, ' ')
    .trim();
}

/** '42155 Payroll' → { number: '42155', name: 'Payroll' } (a number typed into the name). */
function leadingNumber(s: string): { number: string; name: string } | null {
  const m = /^(\d[\d.\-]*)\s*[-–·•:]?\s+(\S.*)$/.exec(s.trim());
  return m ? { number: m[1], name: m[2].trim() } : null;
}

/** Every way an account can be written: its name, its number, and a number typed into its name. */
function accountForms(number: string | undefined, name: string, fullName?: string) {
  const numbers = new Set<string>();
  const names = new Set<string>();
  const add = (n: string | undefined, nm: string) => {
    if (n) numbers.add(n.trim().toLowerCase());
    const k = nameKey(nm);
    if (k) names.add(k);
  };
  add(number, name);
  const lead = leadingNumber(name);
  if (lead) add(lead.number, lead.name);
  if (fullName) {
    const k = nameKey(fullName);
    if (k) names.add(k);
  }
  return { numbers, names };
}

/** One name is the other with words added ('payroll' / 'payroll expenses'), never a stray letter. */
function namesCompatible(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) {
    if (!x) continue;
    for (const y of b) {
      if (!y) continue;
      if (x === y) return true;
      const [short, long] = x.length <= y.length ? [x, y] : [y, x];
      if (short.length >= 4 && (` ${long} `.includes(` ${short} `))) return true;
    }
  }
  return false;
}

/**
 * A full 'Parent:Child' name in its comparable forms, parent by parent ('Payroll Wages' is not
 * 'Payroll:Wages'): as written, and with a number typed in front of a part left out
 * ('6000 Payroll:6010 Wages' = 'Payroll:Wages'). Returns '' if any segment has no comparable
 * characters, so empty keys never match '' === ''.
 */
function fullNameKeys(segments: string[]): { written: string; stripped: string } {
  const parts = segments.map((s) => s.trim()).filter(Boolean);
  const joinNonEmpty = (vals: string[]) => (vals.length > 0 && vals.every(Boolean) ? vals.join(':') : '');
  return {
    written: joinNonEmpty(parts.map(nameKey)),
    stripped: joinNonEmpty(parts.map((s) => nameKey(leadingNumber(s)?.name ?? s))),
  };
}

/** The names of an account already in the chart from the top of its tree down to itself. */
function chartPath(e: ExistingAccount, byId: Map<string, ExistingAccount>): string[] {
  const path: string[] = [];
  const seen = new Set<string>();
  for (let cur: ExistingAccount | undefined = e; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
    seen.add(cur.id);
    path.unshift(cur.name);
  }
  return path;
}

interface ChartForms {
  e: ExistingAccount;
  numbers: Set<string>;
  names: Set<string>;
  /** Its full name, parents included. */
  full: { written: string; stripped: string };
}

/**
 * The comparable forms of every account in the chart, worked out once per chart list: the
 * matcher is asked once for each account of the report against the same list.
 */
const chartFormsCache = new WeakMap<ExistingAccount[], { length: number; forms: ChartForms[] }>();
function chartForms(existing: ExistingAccount[]): ChartForms[] {
  const cached = chartFormsCache.get(existing);
  if (cached && cached.length === existing.length) return cached.forms;
  const byId = new Map(existing.map((e) => [e.id, e]));
  const forms = existing.map((e) => ({ e, ...accountForms(e.code, e.name), full: fullNameKeys(chartPath(e, byId)) }));
  chartFormsCache.set(existing, { length: existing.length, forms });
  return forms;
}

/** Another account of the report being matched, for telling whether a name is its alone. */
export interface GlMatchPeer {
  number?: string;
  name: string;
  fullName: string;
  /** Its Ironbooks type, as guessed from the report. */
  bkType?: string;
}

/**
 * Suggest an existing account for a QB account. The chart already in the file (usually the
 * client's own chart, imported first) is the authority, so a match does not need the GL's
 * guessed type to agree — the type is only a guess from the number, the name and the usage, and
 * a number like 42155 on a Payroll account would otherwise read as Income and miss.
 *
 *   1. same number and the same name                         ('42155 · Payroll' = 42155 Payroll)
 *   2. same number and a compatible name                     (42155 Payroll ≈ 42155 Payroll Expenses)
 *   3. same full name, parents included, and the guessed type
 *                                      ('Payroll Expenses:Wages' = Wages under Payroll Expenses)
 *   4. same name (whatever its parents) and the guessed type, when it is the only one
 *   5. same full name, whatever its type, when it is the only one
 *   6. same name (whatever its parents), whatever its type, when it is the only one
 *
 * A full name is compared as written first; a number typed in front of a part is left out only
 * when that finds nothing, so 'Projects:2024 Jobs:Materials' is not mixed up with
 * 'Projects:2023 Jobs:Materials'.
 *
 * In 4 and 6 an account under other parents is taken only when the name is one account's alone
 * among the report's accounts too (`peers`): 'Payroll Expenses:Wages' and 'Cost of Labor:Wages'
 * are two accounts, and neither is put into another parent's 'Wages' that the other may belong to.
 *
 * A number alone never matches: QB's '6000 · Rent' must not land in a starter chart's
 * '6000 Advertising'.
 */
export function suggestMatch(
  a: Pick<GlAccountView, 'number' | 'name' | 'fullName'>,
  bkType: string,
  existing: ExistingAccount[],
  peers: readonly GlMatchPeer[] = [],
): GlPreviewAccount['match'] {
  const gl = accountForms(a.number, a.name, a.fullName);
  const forms = chartForms(existing);
  const hit = (e: ExistingAccount, reason: string) => ({ accountId: e.id, code: e.code, name: e.name, reason });
  const sameNumber = forms.filter((f) => [...gl.numbers].some((n) => f.numbers.has(n)));
  const exactNum = sameNumber.filter((f) => [...gl.names].some((n) => f.names.has(n)));
  if (exactNum.length === 1) return hit(exactNum[0].e, 'same number and name');
  const looseNum = sameNumber.filter((f) => namesCompatible(gl.names, f.names));
  if (looseNum.length === 1) return hit(looseNum[0].e, 'same account number');

  const segments = (a.fullName || a.name).split(':');
  const glFull = fullNameKeys(segments);
  let byFull = glFull.written ? forms.filter((f) => f.full.written !== '' && f.full.written === glFull.written) : [];
  if (!byFull.length && glFull.stripped) {
    byFull = forms.filter((f) => f.full.stripped !== '' && f.full.stripped === glFull.stripped);
  }
  const byFullType = byFull.filter((f) => f.e.type === bkType);
  if (byFullType.length === 1) return hit(byFullType[0].e, 'same name and type');
  if (byFullType.length > 1) return null;

  // An account with the same name under other parents is taken only when nothing else in the
  // report could be meant by it. A chart account whose own name is the report's whole
  // 'Parent:Child' name (a chart kept without sub-accounts) is not "under other parents".
  const leaf = accountForms(undefined, a.name).names;
  const selfFull = nameKey(a.fullName || a.name);
  const sameLeafPeers = leaf.size
    ? peers.filter(
        (p) => nameKey(p.fullName || p.name) !== selfFull && [...accountForms(undefined, p.name).names].some((n) => leaf.has(n)),
      )
    : [];
  const wholeName = (f: ChartForms) => Boolean(selfFull) && glFull.written.includes(':') && f.names.has(selfFull);
  const byName = gl.names.size ? forms.filter((f) => [...gl.names].some((n) => f.names.has(n))) : [];
  const byNameType = byName.filter((f) => f.e.type === bkType);
  if (byNameType.length === 1 && (wholeName(byNameType[0]) || !sameLeafPeers.some((p) => p.bkType === bkType))) {
    return hit(byNameType[0].e, 'same name and type');
  }
  if (byFull.length === 1) return hit(byFull[0].e, 'same name');
  if (byFull.length > 1) return null;
  if (byName.length === 1 && (wholeName(byName[0]) || !sameLeafPeers.length)) return hit(byName[0].e, 'same name');
  return null;
}

interface Prepared {
  format: string;
  ironbooksLedger: boolean;
  analysis: GlAnalysis;
  existing: ExistingAccount[];
  accounts: GlPreviewAccount[];
}

async function prepare(ctx: ServiceContext, input: GlImportInput): Promise<Prepared> {
  const { report, reference, format, ironbooksLedger } = await loadGlSources(input);
  const choices = input.accounts ?? {};
  const typeOverrides: Record<string, QbAccountType> = {};
  for (const [key, c] of Object.entries(choices)) {
    if (c?.qbType) {
      if (!QB_ACCOUNT_TYPES.includes(c.qbType)) throw validation(`Unknown QuickBooks account type "${c.qbType}".`);
      typeOverrides[key] = c.qbType;
    }
  }
  const analyse = () =>
    analyzeGl(report, {
      reference,
      typeOverrides,
      periodStart: input.periodStart ?? null,
      periodEnd: input.periodEnd ?? null,
    });
  let analysis = analyse();
  const existing = await loadExistingAccounts(ctx);
  const existingIds = new Set(existing.map((e) => e.id));
  // Every account of the report, so a name shared by two of them is not matched on the name alone.
  const peers: GlMatchPeer[] = analysis.accounts.map((x) => ({
    number: x.number,
    name: x.name,
    fullName: x.fullName,
    bkType: toBookkeeperType(x.qbType, x.name).type,
  }));
  const pick = (a: GlAccountView) => {
    const bk = toBookkeeperType(a.qbType, a.name);
    const match = suggestMatch(a, bk.type, existing, peers);
    const chosen = choices[a.key]?.mapTo;
    let mapTo = match ? match.accountId : 'new';
    if (chosen === 'new') mapTo = 'new';
    else if (chosen) {
      if (!existingIds.has(chosen)) throw validation(`"${a.fullName}" is mapped to an account that doesn't exist.`);
      mapTo = chosen;
    }
    return { match, mapTo };
  };
  // An account that lands on one already in the chart takes that account's type, unless the
  // user or a QuickBooks Account List / Trial Balance said otherwise: the chart is the client's
  // own, the GL's type was only a guess. Re-analyse with those types so balance signs and the
  // proof follow them, and the account no longer asks to be checked.
  const firstPicks = new Map(analysis.accounts.map((a) => [a.key, pick(a)]));
  const fromChart = new Map<string, ExistingAccount>();
  for (const a of analysis.accounts) {
    const mapTo = firstPicks.get(a.key)!.mapTo;
    if (mapTo === 'new' || typeOverrides[a.key] || a.typeSource === 'reference') continue;
    const target = existing.find((e) => e.id === mapTo)!;
    const label = qbAccountTypeLabel(target);
    if (!(QB_ACCOUNT_TYPES as readonly string[]).includes(label)) continue;
    fromChart.set(a.key, target);
    if (label !== a.qbType) typeOverrides[a.key] = label as QbAccountType;
  }
  if (Object.keys(typeOverrides).some((k) => fromChart.has(k))) analysis = analyse();
  const mapped = analysis.accounts.map((a0) => {
    const chart = fromChart.get(a0.key);
    const a: GlAccountView = chart
      ? {
          ...a0,
          typeSource: 'reference',
          confidence: 'exact',
          typeReason: `From your chart of accounts: ${[chart.code, chart.name].filter(Boolean).join(' ')}`,
        }
      : a0;
    const { match, mapTo } = firstPicks.get(a.key) ?? pick(a);
    const bk = chart ? { type: chart.type, subtype: chart.subtype } : toBookkeeperType(a.qbType, a.name);
    return { ...a, bkType: bk.type, bkSubtype: bk.subtype, match, mapTo };
  });
  for (const a of mapped) {
    if (a.mapTo === 'new') continue;
    const target = existing.find((e) => e.id === a.mapTo)!;
    if (target.type !== a.bkType) {
      analysis.warnings.push(
        `"${a.fullName}" (${a.qbType}) is mapped to "${target.code} ${target.name}", which is a ${target.type} account.`,
      );
    }
  }
  return { format, ironbooksLedger, analysis, existing, accounts: mapped };
}

export async function previewGlImport(ctx: ServiceContext, input: GlImportInput): Promise<GlPreview> {
  const p = await prepare(ctx, input);
  const { analysis } = p;
  const [other] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        sql`(${journalEntries.sourceRef} IS NULL OR ${journalEntries.sourceRef} NOT LIKE 'qbgl:%')`,
      ),
    );
  const already = await existingRefs(ctx, refsToLookUp(analysis.transactions));
  const count = (role: string) => analysis.names.filter((n) => n.role === role).length;
  const existingEntries = await nonGlEntriesIn(
    ctx,
    p.accounts.filter((a) => a.mapTo !== 'new').map((a) => a.mapTo),
  );
  if (existingEntries.length) {
    analysis.warnings.push(
      `${existingEntries.length} account(s) this report posts to already hold balances that did not come from a General Ledger import, so the General Ledger would count them twice: ${describeExistingEntries(existingEntries)}. Remove those entries first (for IIF opening balances: void the "Opening balance for …" entries), or map those QuickBooks accounts to new accounts. Importing anyway needs your explicit confirmation.`,
    );
  }
  if ((other?.n ?? 0) > 0) {
    analysis.warnings.push(
      `This company file already has ${other!.n} posted transaction(s) that did not come from a General Ledger import. The proof only checks what this import brings in; if those transactions cover the same period, balances will be counted twice.`,
    );
  }
  return {
    format: p.format,
    meta: analysis.meta,
    accounts: p.accounts,
    totals: analysis.totals,
    stats: analysis.stats,
    review: analysis.review,
    names: {
      customers: count('customer'),
      vendors: count('vendor'),
      employees: count('employee'),
      other: count('other'),
      list: analysis.names,
    },
    classes: analysis.classes,
    reference: analysis.reference,
    tbUnmatched: analysis.tbUnmatched,
    errors: analysis.errors,
    warnings: analysis.warnings,
    existingAccounts: p.existing,
    qbTypes: QB_ACCOUNT_TYPES,
    otherPostedEntries: other?.n ?? 0,
    alreadyImported: analysis.transactions.filter((t) => isAlreadyImported(t, already)).length,
    existingEntries,
  };
}

/**
 * Every sourceRef a rebuilt transaction may be in the books under: its own, and for entries that
 * 1.8.13 rebuilt differently, the ones it gave the entries that held their lines (GlTxn.legacyRefs).
 */
const refsToLookUp = (txns: GlTxn[]) => txns.flatMap((t) => [t.ref, ...(t.legacyRefs ?? [])]);

/** Imported before: its own sourceRef is in the books (`posted`, from existingRefs), or one of its legacy ones. */
const isAlreadyImported = (t: GlTxn, posted: Set<string>) =>
  posted.has(t.ref) || (t.legacyRefs ?? []).some((r) => posted.has(r));

/**
 * A sentence for the refusal when the books hold only some of the entries an earlier import made
 * of the same lines. 1.8.13 could record the lines of one entry in two entries (GlTxn.legacyRefs
 * then names both). With one of the two voided and the other (`refs`) still in the books, the
 * entry is skipped as imported before, but part of its amounts is missing, so the accounts cannot
 * match. Says which entries to void. Empty when there are none.
 */
async function leftOfOlderImport(ctx: ServiceContext, refs: string[]): Promise<string> {
  if (!refs.length) return '';
  const rows = await ctx.db
    .select({ number: journalEntries.entryNumber, date: journalEntries.date, description: journalEntries.description })
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, ctx.companyId), inArray(journalEntries.sourceRef, refs), sql`${journalEntries.status} <> 'void'`))
    .orderBy(asc(journalEntries.entryNumber));
  if (!rows.length) return '';
  const SHOWN = 5;
  const named = rows
    .slice(0, SHOWN)
    .map((r) => `journal entry ${r.number} dated ${r.date.toISOString().slice(0, 10)} ("${r.description}")`)
    .join(', ');
  const more = rows.length > SHOWN ? `, and ${rows.length - SHOWN} more` : '';
  const one = rows.length === 1;
  return ` An earlier import of this report recorded some of its entries together. Part of what it recorded has been voided and part is still in the books: ${named}${more}. Void ${one ? 'that entry' : 'those entries'} too, then import again.`;
}

/** sourceRefs (of non-void entries) that already exist in this company. */
async function existingRefs(ctx: ServiceContext, refs: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < refs.length; i += 500) {
    const chunk = refs.slice(i, i + 500);
    if (!chunk.length) continue;
    const rows = await ctx.db
      .select({ ref: journalEntries.sourceRef })
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, ctx.companyId),
          inArray(journalEntries.sourceRef, chunk),
          sql`${journalEntries.status} <> 'void'`,
        ),
      );
    for (const r of rows) if (r.ref) found.add(r.ref);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export interface GlProofRow {
  accountId: string;
  code: string;
  name: string;
  /** QB accounts (full names) mapped into this account. */
  qbAccounts: string[];
  /** Report ending balance (debit-positive). */
  expected: string;
  /**
   * Balance of everything imported from QB GL reports, as of the period end, read the way the
   * report reads it: when the report leaves earlier fiscal years' income and expenses to Retained
   * Earnings, so does this.
   */
  actual: string;
  difference: string;
  /** QB Trial Balance figure, when a TB export was supplied. */
  trialBalance: string | null;
  trialBalanceDifference: string | null;
  /** A plain sentence shown with the row when `actual` is not simply the account's ledger balance. */
  note?: string;
}

export interface GlProof {
  asOf: string;
  rows: GlProofRow[];
  allMatch: boolean;
  mismatches: number;
  trialBalanceCompared: boolean;
  trialBalanceMatches: boolean;
  /** Whole company ledger as of the period end. */
  ledger: { debits: string; credits: string; balanced: boolean };
  /** Balance of 'QB Import Suspense' (debit-positive), when it exists. */
  suspense: string | null;
  tbUnmatched: GlAnalysis['tbUnmatched'];
}

export interface GlImportResult {
  ok: boolean;
  dryRun: boolean;
  rolledBack: boolean;
  message: string;
  proof: GlProof;
  counts: {
    accountsCreated: number;
    accountsMapped: number;
    classesCreated: number;
    customersCreated: number;
    vendorsCreated: number;
    employeesCreated: number;
    entriesPosted: number;
    entriesAlreadyImported: number;
    openingEntryPosted: boolean;
    reviewItems: number;
    /** Payee → account patterns found in the imported history, offered as bank rules. */
    payeePatterns: number;
  };
  review: GlReviewItem[];
  /** Amount moved to 'QB Import Suspense' (absolute total of the variance lines), if any. */
  variancePosted: string | null;
  importId: string | null;
  warnings: string[];
  /**
   * Accounts this import posts to that also hold entries from elsewhere (any date). Non-empty
   * with ok:false = refused until `acceptExistingEntries`; with ok:true = the user accepted.
   */
  existingEntries?: GlExistingEntries[];
}

/** Thrown inside the import transaction to roll it back while returning a result. */
class Rollback extends Error {
  constructor(public result: GlImportResult) {
    super('rollback');
  }
}

export const QB_SUSPENSE = { code: 'QB-SUSPENSE', name: 'QB Import Suspense' } as const;

const utcDate = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const endOfDay = (iso: string) => new Date(`${iso}T23:59:59.999Z`);

function sanitiseCode(name: string): string {
  return name
    .trim()
    .replace(/[^a-zA-Z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .toUpperCase()
    .slice(0, 20);
}

function splitPersonName(raw: string): { firstName: string; lastName: string } {
  // Same convention as the IIF importer: QB writes "Last, First" (or "First Last").
  if (raw.includes(',')) {
    const [last, first] = raw.split(',').map((s) => s.trim());
    return { firstName: first || last, lastName: last };
  }
  const parts = raw.trim().split(/\s+/);
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') || parts[0] };
}

/** Sum of imported (qbgl:*) postings per account, debit-positive, up to `asOf` inclusive. */
async function importedBalances(ctx: ServiceContext, asOf: Date, onlyImported = true): Promise<Map<string, Decimal>> {
  const rows = await ctx.db
    .select({
      accountId: journalEntryLines.accountId,
      dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        onlyImported ? like(journalEntries.sourceRef, 'qbgl:%') : undefined,
        lte(journalEntries.date, asOf),
      ),
    )
    .groupBy(journalEntryLines.accountId);
  return new Map(rows.map((r) => [r.accountId, Money.of(r.dr).minus(Money.of(r.cr))]));
}

/**
 * The accounts QuickBooks' fiscal-year view moves balances between: income and expense accounts
 * (cost of goods sold, other income / expense included), and the Retained Earnings account that
 * takes their earlier years' net income. `qbNamesOf` holds the accounts the report lists.
 *
 * Retained Earnings is an equity account with that detail type (how the reports and the year-end
 * close find it, lib/services/retainedEarnings.ts) or that name, here or in QuickBooks.
 */
function fiscalYearAccounts(allBk: Map<string, ExistingAccount>, qbNamesOf: Map<string, string[]>) {
  const isPnl = (id: string) => {
    const t = allBk.get(id)?.type;
    return t === 'revenue' || t === 'expense';
  };
  const isRetained = (a: ExistingAccount) =>
    a.type === 'equity' &&
    (a.subtype === 'retained_earnings' ||
      /^retained earnings$/i.test(a.name.trim()) ||
      (qbNamesOf.get(a.id) ?? []).some((n) => /(^|:)\s*retained earnings$/i.test(n.trim())));
  // QuickBooks' Retained Earnings is the one its report lists. A chart's own 3900 that the report
  // never mentions is not where QuickBooks shows the earlier years; it only breaks a tie.
  const rank = (a: ExistingAccount) => (qbNamesOf.has(a.id) ? 0 : 2) + (a.code === '3900' ? 0 : 1);
  const retained = [...allBk.values()].filter(isRetained).sort((a, b) => rank(a) - rank(b))[0] ?? null;
  return { isPnl, retained };
}

/**
 * What QuickBooks has moved out of the income and expense accounts by a given day: each one's
 * balance from before that day (debit-positive), and their total, which is in Retained Earnings.
 */
interface PriorYears {
  pnl: Map<string, Decimal>;
  net: Decimal;
}

/** The income and expense part of `balances` (zero balances left out), as a PriorYears. */
function priorYearsOf(balances: Map<string, Decimal>, isPnl: (id: string) => boolean): PriorYears {
  const pnl = new Map<string, Decimal>();
  let net = Money.zero();
  for (const [id, bal] of balances) {
    if (!isPnl(id) || bal.isZero()) continue;
    pnl.set(id, bal);
    net = net.plus(bal);
  }
  return { pnl, net };
}

/** All-time balances as QuickBooks shows them once `prior` has gone to Retained Earnings. */
function withPriorYearsClosed(allTime: Map<string, Decimal>, prior: PriorYears, retainedId: string | null): Map<string, Decimal> {
  const out = new Map(allTime);
  for (const [id, bal] of prior.pnl) out.set(id, (out.get(id) ?? Money.zero()).minus(bal));
  if (retainedId && !prior.net.isZero()) out.set(retainedId, (out.get(retainedId) ?? Money.zero()).plus(prior.net));
  return out;
}

/**
 * The imported balances as QuickBooks prints them on its Trial Balance (as of `asOf`): income and
 * expense accounts (cost of goods sold, other income / expense included) only for the fiscal year
 * that contains `asOf`, and the net income of the years before in Retained Earnings. Returns a
 * function of the all-time balances (debit-positive) that gives the Trial Balance view; when
 * there is nothing before the fiscal year it changes nothing.
 */
async function trialBalanceView(
  ctx: ServiceContext,
  asOf: Date,
  isPnl: (id: string) => boolean,
  retainedId: string | null,
): Promise<(allTime: Map<string, Decimal>) => Promise<Map<string, Decimal>>> {
  const fyStart = await fiscalYearStartFor(ctx, asOf);
  return async (allTime) => {
    const before = await importedBalances(ctx, new Date(fyStart.getTime() - 1));
    return withPriorYearsClosed(allTime, priorYearsOf(before, isPnl), retainedId);
  };
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "July 1", for a message. */
function monthAndDay(d: Date): string {
  return `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** How a report's beginning balances are compared with the books (see beginningBalanceReading). */
interface BeginningReading {
  /**
   * The earlier fiscal years' income and expenses that the report shows in Retained Earnings
   * instead of on their own accounts. Null: the report is compared with plain running balances.
   */
  prior: PriorYears | null;
  /** The account the report shows them in, when Ironbooks knows it. */
  retainedId: string | null;
  /** `retainedId` was worked out from the balances, not read from the chart: the person is told. */
  guessedRetained: boolean;
  /**
   * Income and expense accounts (as typed here) that the report carries into its fiscal year with
   * a balance, so QuickBooks does not treat them as income or expense: they are never closed.
   */
  carried: Set<string>;
  /**
   * Income and expense accounts whose balance in the report runs across the first day of the
   * fiscal year as it is set here, which QuickBooks never does: the person is told, because the
   * usual reason is a fiscal year set differently from QuickBooks'.
   */
  carriedOver: string[];
  /** First day of the company's fiscal year that holds the report's start; null when not looked up. */
  fyStart: Date | null;
}

/**
 * How a report's beginning balances count the income and expenses from before its fiscal year.
 *
 * QuickBooks starts every income and expense account at zero on the first day of a fiscal year and
 * shows the earlier years' net income in Retained Earnings, without posting anything. The books
 * here keep every imported entry on its own account, so a report that begins in a later fiscal
 * year has to be compared with the books read the same way; taking the plain running balances
 * would "correct" every income and expense account back to zero and wipe out the earlier years'
 * Profit & Loss.
 *
 * The rule, in order:
 *   1. Ironbooks' own ledger workbook carries running balances across years: nothing is closed.
 *   2. Any other file is read the QuickBooks way, with the fiscal year this company is set to.
 *   3. An income or expense account that begins a fiscal year with a balance is not one QuickBooks
 *      closes (an owner's draw account typed as an expense here, a hand-built report with running
 *      balances, or a fiscal year set differently from QuickBooks'): it is left out and compared
 *      as it stands, and the person is told (`carriedOver`).
 *   4. A report that begins inside the company's fiscal year with every income and expense account
 *      at zero, while the books hold income or expenses for that year so far, is refused: posting
 *      it would reverse those months. The message says what was seen and the two possible causes.
 *   5. A report that begins inside the fiscal year is compared with running balances when its
 *      Retained Earnings account begins exactly where the books' ledger has it although earlier
 *      years made or lost money (QuickBooks, with the same fiscal year, would show it ahead by
 *      that amount), no other equity account of the report begins ahead of the books by exactly
 *      that amount (then the money was moved out of Retained Earnings by an entry in QuickBooks),
 *      and at least one income or expense account still carries its earlier years.
 *      When the earlier years net to exactly zero, Retained Earnings cannot tell, and every one of
 *      those accounts must carry its earlier years. The person is told (`carriedOver`).
 * `before` holds the books' balances on the day before the period.
 */
async function beginningBalanceReading(
  ctx: ServiceContext,
  periodStart: string,
  before: Map<string, Decimal>,
  expectedBegin: Map<string, Decimal>,
  allBk: Map<string, ExistingAccount>,
  fy: ReturnType<typeof fiscalYearAccounts>,
  ironbooksLedger: boolean,
): Promise<BeginningReading> {
  const namedRetained = fy.retained?.id ?? null;
  const running: BeginningReading = {
    prior: null,
    retainedId: namedRetained,
    guessedRetained: false,
    carried: new Set(),
    carriedOver: [],
    fyStart: null,
  };
  if (ironbooksLedger) return running;

  const start = new Date(`${periodStart}T00:00:00.000Z`);
  const fyStart = await fiscalYearStartFor(ctx, start);
  const atFyStart = fyStart.getTime() === start.getTime();
  const inBooks = (id: string) => before.get(id) ?? Money.zero();
  const reportPnl = [...expectedBegin].filter(([id]) => fy.isPnl(id));
  const carried = new Set<string>();
  if (atFyStart) {
    for (const [id, target] of reportPnl) if (!target.isZero()) carried.add(id);
  }
  const closes = (id: string) => fy.isPnl(id) && !carried.has(id);
  const prior = priorYearsOf(atFyStart ? before : await importedBalances(ctx, new Date(fyStart.getTime() - 1)), closes);
  const found = { carried, carriedOver: [...carried], fyStart };
  // Equity accounts of the report that begin ahead of the books by exactly the earlier years' net income.
  const holders = [...expectedBegin].filter(
    ([id, target]) => allBk.get(id)?.type === 'equity' && target.minus(inBooks(id)).equals(prior.net),
  );

  if (!atFyStart) {
    const thisYearSoFar = (id: string) => inBooks(id).minus(prior.pnl.get(id) ?? Money.zero());
    const held = reportPnl.filter(([id]) => !thisYearSoFar(id).isZero());
    if (reportPnl.length > 0 && reportPnl.every(([, target]) => target.isZero()) && held.length > 0) {
      const yearEnd = new Date(start.getTime() - 86_400_000);
      const mm = String(yearEnd.getUTCMonth() + 1).padStart(2, '0');
      // The setting is one date for every year: February ends on the 28th.
      const dd = yearEnd.getUTCMonth() === 1 ? '28' : String(yearEnd.getUTCDate()).padStart(2, '0');
      const amounts = held
        .slice(0, 3)
        .map(([id]) => `${toAmountString(thisYearSoFar(id).abs())} on "${allBk.get(id)?.name ?? ''}"`)
        .join(', ');
      const more = held.length > 3 ? ` and on ${held.length - 3} more` : '';
      throw validation(
        `Nothing was saved. Every income and expense account in this report starts from zero on ${monthAndDay(start)}, ${start.getUTCFullYear()}, while Ironbooks holds ${amounts}${more} from earlier in this fiscal year. The usual cause: QuickBooks' fiscal year starts on ${monthAndDay(start)} (check the first month of the fiscal year in QuickBooks' company information). If it does, set Fiscal Year End to ${mm}-${dd} under Preferences > Accounting, where the fiscal year now starts on ${monthAndDay(fyStart)}, and import this report again. The other cause: those amounts were removed or moved to other accounts in QuickBooks after the earlier period was imported. Then export the earlier period's General Ledger from QuickBooks again and import it first: its practice run shows the differences and lets you bring them in. After that this report imports.`,
      );
    }
    const fromEarlierYears = reportPnl.filter(([id]) => prior.pnl.has(id));
    const stillCarried = fromEarlierYears.filter(([id, target]) => target.equals(inBooks(id)));
    const retainedUnmoved =
      namedRetained !== null && expectedBegin.has(namedRetained) && expectedBegin.get(namedRetained)!.equals(inBooks(namedRetained));
    // Retained Earnings unmoved has another explanation in a real QuickBooks report: an entry
    // made in QuickBooks that took the earlier years' net income out of it into another equity
    // account (a year-end entry to Owner Capital). That account then begins ahead of the books by
    // exactly that amount, and one coinciding income or expense account proves nothing.
    const movedToEquity = !prior.net.isZero() && holders.length > 0;
    if (
      stillCarried.length > 0 &&
      retainedUnmoved &&
      !movedToEquity &&
      (!prior.net.isZero() || stillCarried.length === fromEarlierYears.length)
    ) {
      return { ...running, carriedOver: fromEarlierYears.map(([id]) => id), fyStart };
    }
  }

  if (!prior.pnl.size) return { ...running, ...found };
  if ((namedRetained !== null && expectedBegin.has(namedRetained)) || prior.net.isZero()) {
    return { prior, retainedId: namedRetained, guessedRetained: false, ...found };
  }
  // QuickBooks' Retained Earnings account can carry another name ("Owners Equity" in a sole
  // proprietor's file), and the report does not say which account it is. When exactly one equity
  // account begins ahead of the books by the earlier years' net income, that one is taken, and
  // the person is told which, because an entry of that amount made in QuickBooks afterwards looks
  // the same. Otherwise the opening balances cannot balance and the import stops with a message.
  if (holders.length === 1) return { prior, retainedId: holders[0][0], guessedRetained: true, ...found };
  return { prior, retainedId: namedRetained, guessedRetained: false, ...found };
}

/** Total debits and credits of the whole ledger (all posted entries) up to `asOf`. */
async function ledgerTotals(ctx: ServiceContext, asOf: Date) {
  const [row] = await ctx.db
    .select({
      dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        lte(journalEntries.date, asOf),
      ),
    );
  return { dr: Money.of(row?.dr), cr: Money.of(row?.cr) };
}

export async function runGlImport(
  ctx: ServiceContext,
  input: GlImportInput,
  opts: { dryRun?: boolean } = {},
): Promise<GlImportResult> {
  // One import at a time per company (importLock.ts): a second run of the same report started
  // while the first was posting read the chart of accounts before the first committed, then
  // failed on "Account code … already exists" instead of finding everything already imported.
  if (opts.dryRun) return withImportLock(ctx, () => runGlImportUnanalyzed(ctx, input, opts));
  // A bulk load: fresh planner statistics afterwards (PGlite has no autovacuum; best-effort).
  return withImportLock(ctx, () => withPlannerStats(ctx.db, 'GL import', () => runGlImportUnanalyzed(ctx, input, opts)));
}

async function runGlImportUnanalyzed(
  ctx: ServiceContext,
  input: GlImportInput,
  opts: { dryRun?: boolean },
): Promise<GlImportResult> {
  const dryRun = !!opts.dryRun;
  const p = await prepare(ctx, input);
  const { analysis } = p;
  if (analysis.errors.length) {
    throw new ServiceError(
      'VALIDATION',
      `The report can't be imported yet: ${analysis.errors[0]}${analysis.errors.length > 1 ? ` (and ${analysis.errors.length - 1} more problem(s))` : ''}`,
      { errors: analysis.errors },
    );
  }
  const periodEnd = analysis.meta.periodEnd;
  const periodStart = analysis.meta.periodStart;
  if (!periodEnd) throw validation('The report period end date is unknown. Enter it and try again.');

  try {
    const done = await inTransaction(ctx, async (tx) => {
      const warnings = [...analysis.warnings];
      const counts: GlImportResult['counts'] = {
        accountsCreated: 0,
        accountsMapped: 0,
        classesCreated: 0,
        customersCreated: 0,
        vendorsCreated: 0,
        employeesCreated: 0,
        entriesPosted: 0,
        entriesAlreadyImported: 0,
        openingEntryPosted: false,
        reviewItems: analysis.review.length,
        payeePatterns: 0,
      };

      // ---- 1. Chart of accounts ------------------------------------------------
      const bkIdOf = new Map<string, string>(); // GL key → Ironbooks account id
      const bkTypeOf = new Map<string, string>();
      const takenCodes = new Set(p.existing.map((e) => e.code));
      const typeById = new Map(p.existing.map((e) => [e.id, e.type]));
      const pickCode = (a: GlPreviewAccount): string => {
        const candidates = [a.number, a.number ? `${a.number}-QB` : null, sanitiseCode(a.name) || 'QB-ACCT'];
        for (const c of candidates) if (c && !takenCodes.has(c)) return c;
        const base = (a.number ?? sanitiseCode(a.name) ?? 'QB').slice(0, 16) || 'QB';
        for (let n = 2; n < 10000; n++) if (!takenCodes.has(`${base}-${n}`)) return `${base}-${n}`;
        throw validation(`No free account code for "${a.fullName}".`);
      };
      const ordered = [...p.accounts].sort((x, y) => x.depth - y.depth || x.order - y.order);
      for (const a of ordered) {
        if (a.mapTo !== 'new') {
          bkIdOf.set(a.key, a.mapTo);
          bkTypeOf.set(a.key, typeById.get(a.mapTo) ?? a.bkType);
          counts.accountsMapped++;
          continue;
        }
        const code = pickCode(a);
        if (a.number && code !== a.number) {
          warnings.push(`Account number ${a.number} is already used, so "${a.fullName}" was created as ${code}.`);
        }
        const parentId = a.parentKey ? bkIdOf.get(a.parentKey) ?? null : null;
        const parentOk = parentId && (bkTypeOf.get(a.parentKey!) ?? '') === a.bkType;
        if (parentId && !parentOk) {
          warnings.push(`"${a.fullName}" was created at the top level because its parent is a different account type.`);
        }
        const row = await createAccount(tx, {
          code,
          name: a.name,
          type: a.bkType as never,
          subtype: a.bkSubtype,
          parentId: parentOk ? parentId : null,
          description: `Imported from QuickBooks (${a.qbType}: ${a.label})`,
        });
        takenCodes.add(code);
        bkIdOf.set(a.key, row.id);
        bkTypeOf.set(a.key, a.bkType);
        counts.accountsCreated++;
      }

      // ---- 2. Classes ('Parent:Child') -----------------------------------------
      const classRows = await tx.db
        .select({ id: classesTable.id, name: classesTable.name, parentId: classesTable.parentId, isActive: classesTable.isActive })
        .from(classesTable)
        .where(eq(classesTable.companyId, tx.companyId));
      // A new class cannot be added under an inactive one, and the report says the parent is in
      // use: make it active again (and say so) instead of stopping the whole import.
      const reactivateClass = async (id: string, path: string, child: string) => {
        const row = classRows.find((r) => r.id === id);
        if (!row || row.isActive) return;
        await tx.db
          .update(classesTable)
          .set({ isActive: true })
          .where(and(eq(classesTable.id, id), eq(classesTable.companyId, tx.companyId)));
        await writeAudit(tx, {
          action: 'update',
          entityType: 'class',
          entityId: id,
          oldValues: { isActive: false },
          newValues: { isActive: true },
        });
        row.isActive = true;
        warnings.push(`Class "${path}" was inactive. It is active again, because this report uses "${child}" under it.`);
      };
      const classIdOf = new Map<string, string>(); // full path (lowercase) → id
      const pathOfClass = (id: string, seen = new Set<string>()): string => {
        const c = classRows.find((r) => r.id === id);
        if (!c || seen.has(id)) return '';
        seen.add(id);
        return c.parentId ? `${pathOfClass(c.parentId, seen)}:${c.name}` : c.name;
      };
      for (const c of classRows) classIdOf.set(pathOfClass(c.id).toLowerCase(), c.id);
      for (const full of analysis.classes) {
        const segs = full.split(':').map((s) => s.trim()).filter(Boolean);
        let path = '';
        let parentId: string | null = null;
        for (const seg of segs) {
          const parentPath = path;
          path = path ? `${path}:${seg}` : seg;
          let id = classIdOf.get(path.toLowerCase());
          if (!id) {
            if (parentId) await reactivateClass(parentId, parentPath, path);
            const created = await createClass(tx, { name: seg, parentId });
            id = created.id;
            classIdOf.set(path.toLowerCase(), id);
            classRows.push({ id, name: seg, parentId, isActive: true });
            counts.classesCreated++;
          }
          parentId = id;
        }
      }
      const classIdFor = (name: string) =>
        name ? classIdOf.get(name.split(':').map((s) => s.trim()).join(':').toLowerCase()) ?? null : null;

      // ---- 3. Names → customers / vendors / employees ----------------------------
      const custRows = await tx.db
        .select({ id: customersTable.id, name: customersTable.displayName, parentId: customersTable.parentId })
        .from(customersTable)
        .where(eq(customersTable.companyId, tx.companyId));
      const vendRows = await tx.db
        .select({ name: vendorsTable.displayName })
        .from(vendorsTable)
        .where(eq(vendorsTable.companyId, tx.companyId));
      const empRows = await tx.db
        .select({ first: employeesTable.firstName, last: employeesTable.lastName })
        .from(employeesTable)
        .where(eq(employeesTable.companyId, tx.companyId));
      // Customers by display name AND full "Customer:Job" path: a job set up in Ironbooks ("Job 1"
      // under "Acme Corp") is the GL's "Acme Corp:Job 1", never a second customer.
      const custByName = customerKeyIndex(custRows.map((c) => ({ id: c.id, displayName: c.name, parentId: c.parentId })));
      const custKey = customerKey;
      const vendSet = new Set(vendRows.map((v) => v.name.toLowerCase()));
      const anyList = new Set([...custRows.map((c) => c.name.toLowerCase()), ...custByName.keys(), ...vendSet]);
      const empKey = (f: string, l: string) => `${f} ${l}`.toLowerCase();
      const empSet = new Set(empRows.map((e) => empKey(e.first, e.last)));
      const tryCreate = async (label: string, fn: () => Promise<unknown>): Promise<boolean> => {
        try {
          await fn();
          return true;
        } catch (err) {
          if (err instanceof ServiceError && err.code === 'VALIDATION') {
            warnings.push(`${label} was not added to your lists: ${err.message}`);
            return false;
          }
          throw err;
        }
      };
      const ensureCustomer = async (full: string): Promise<string | null> => {
        const existingId = custByName.get(custKey(full));
        if (existingId) return existingId;
        const segs = full.split(':').map((s) => s.trim()).filter(Boolean);
        const parentId = segs.length > 1 ? await ensureCustomer(segs.slice(0, -1).join(':')) : null;
        let id: string | null = null;
        const ok = await tryCreate(`Customer "${full}"`, async () => {
          const row = await createCustomer(tx, { displayName: full, parentId });
          id = row.id;
        });
        if (ok && id) {
          custByName.set(custKey(full), id);
          anyList.add(full.toLowerCase());
          counts.customersCreated++;
        }
        return id;
      };
      const ensureVendor = async (name: string) => {
        const lower = name.toLowerCase();
        if (vendSet.has(lower)) return;
        if (await tryCreate(`Vendor "${name}"`, () => createVendor(tx, { displayName: name }))) {
          vendSet.add(lower);
          anyList.add(lower);
          counts.vendorsCreated++;
        }
      };
      // Every A/R line carries a customer and every A/P line a vendor (QB's rule, and what aging,
      // statements and QuickReports read). The list a name goes to is decided by the account it
      // sits on in THIS file (after the mapping step), not by a guess from transaction types: a
      // customer that only appears on General Journal or refund-check lines, or a name that
      // already exists on the other list, still gets the customer / vendor record its line needs.
      const controlKind = new Map<string, 'ar' | 'ap' | null>();
      for (const a of p.accounts) {
        const id = bkIdOf.get(a.key)!;
        const ex = p.existing.find((e) => e.id === id);
        controlKind.set(a.key, controlSideOfAccount(ex ?? { type: a.bkType, subtype: a.bkSubtype }));
      }
      const controlNames = new Map<string, { name: string; ar: boolean; ap: boolean }>();
      for (const t of analysis.transactions) {
        for (const l of t.lines) {
          const side = controlKind.get(l.accountKey);
          const raw = side ? (l.name || t.name).trim() : '';
          if (!raw) continue;
          const c = controlNames.get(raw.toLowerCase()) ?? { name: raw, ar: false, ap: false };
          c[side!] = true;
          controlNames.set(raw.toLowerCase(), c);
        }
      }
      for (const c of controlNames.values()) {
        if (c.ar && !custByName.has(custKey(c.name))) await ensureCustomer(c.name);
        if (c.ap) await ensureVendor(c.name);
      }
      for (const n of analysis.names) {
        const lower = n.name.toLowerCase();
        if (controlNames.has(lower)) continue; // handled above
        if (n.role === 'customer') {
          if (!anyList.has(lower)) await ensureCustomer(n.name);
        } else if (n.role === 'vendor') {
          if (!anyList.has(lower)) await ensureVendor(n.name);
        } else if (n.role === 'employee') {
          const { firstName, lastName } = splitPersonName(n.name);
          if (!empSet.has(empKey(firstName, lastName))) {
            if (
              await tryCreate(`Employee "${n.name}"`, () =>
                createEmployee(tx, { firstName, lastName, payType: 'hourly', payRate: 0 }),
              )
            ) {
              empSet.add(empKey(firstName, lastName));
              counts.employeesCreated++;
            }
          }
        }
      }

      // ---- 4. Opening balances ---------------------------------------------------
      // Post only what is not already in the books from an earlier GL import (so importing
      // consecutive periods — or the same report twice — never doubles a balance). "Already in the
      // books" is read the way the report reads it: a report that begins in a later fiscal year
      // shows income and expenses from zero and the earlier years in Retained Earnings, and must
      // not post anything to take them off their accounts.
      const expectedBegin = new Map<string, Decimal>();
      const expectedEnd = new Map<string, Decimal>();
      const qbNamesOf = new Map<string, string[]>();
      for (const a of p.accounts) {
        const id = bkIdOf.get(a.key)!;
        expectedBegin.set(id, (expectedBegin.get(id) ?? Money.zero()).plus(a.beginning));
        expectedEnd.set(id, (expectedEnd.get(id) ?? Money.zero()).plus(a.ending));
        qbNamesOf.set(id, [...(qbNamesOf.get(id) ?? []), a.fullName]);
      }
      // Opening balances that the import of a later period dated inside this one, looked up before
      // this report posts anything: when the proof fails, they are the usual reason. With nothing
      // imported before them, a later period was imported first, and they hold everything this
      // report brings in; otherwise they are a difference the later period found.
      let laterOpening: { date: Date; nothingBefore: boolean } | null = null;
      if (periodStart) {
        const imported = and(eq(journalEntries.companyId, tx.companyId), eq(journalEntries.status, 'posted'), like(journalEntries.sourceRef, 'qbgl:%'));
        const [later] = await tx.db
          .select({ id: journalEntries.id, date: journalEntries.date })
          .from(journalEntries)
          .where(
            and(
              imported,
              like(journalEntries.sourceRef, 'qbgl:open:%'),
              gt(journalEntries.date, endOfDay(dayBefore(periodStart))),
              lte(journalEntries.date, endOfDay(periodEnd)),
            ),
          )
          .orderBy(journalEntries.date)
          .limit(1);
        if (later) {
          const [earlier] = await tx.db
            .select({ id: journalEntries.id })
            .from(journalEntries)
            .where(and(imported, lte(journalEntries.date, endOfDay(later.date.toISOString().slice(0, 10))), sql`${journalEntries.id} <> ${later.id}`))
            .limit(1);
          laterOpening = { date: later.date, nothingBefore: !earlier };
        }
      }
      const allBk = new Map((await loadExistingAccounts(tx)).map((a) => [a.id, a]));
      const fyAccounts = fiscalYearAccounts(allBk, qbNamesOf);
      // The earlier fiscal years' income and expenses that this report shows in Retained Earnings
      // instead of on their own accounts (see beginningBalanceReading), fixed here, before anything
      // is posted, so the proof below reads the books exactly as the opening balances did.
      let closed: BeginningReading = {
        prior: null,
        retainedId: fyAccounts.retained?.id ?? null,
        guessedRetained: false,
        carried: new Set(),
        carriedOver: [],
        fyStart: null,
      };
      // Debit-positive total as "net income of 1800.00" / "net loss of 250.00".
      const netIncomeWords = (net: Decimal) =>
        `net ${net.isPositive() ? 'loss' : 'income'} of ${toAmountString(net.abs())}`;
      // '"Sales", "Rent Expense", "Insurance" and 2 more', for a message.
      const namedAccounts = (ids: string[]) =>
        `${ids.slice(0, 3).map((id) => `"${allBk.get(id)?.name ?? ''}"`).join(', ')}${ids.length > 3 ? ` and ${ids.length - 3} more` : ''}`;
      const anyBeginning = [...expectedBegin.values()].some((v) => !v.isZero());
      const priorImported = periodStart ? await importedBalances(tx, endOfDay(dayBefore(periodStart))) : new Map<string, Decimal>();
      const anyPriorImported = [...priorImported.values()].some((v) => !v.isZero());
      if (anyBeginning || anyPriorImported) {
        if (!periodStart) throw validation('Enter the report start date so the opening balances can be dated.');
        const openDate = dayBefore(periodStart);
        const allTimeBefore = priorImported;
        closed = await beginningBalanceReading(tx, periodStart, allTimeBefore, expectedBegin, allBk, fyAccounts, p.ironbooksLedger);
        if (closed.prior && closed.guessedRetained && closed.retainedId) {
          const name = allBk.get(closed.retainedId)?.name ?? '';
          warnings.push(
            `QuickBooks keeps the earlier years' ${netIncomeWords(closed.prior.net)} in "${name}". Ironbooks leaves it on the income and expense accounts and shows it as Retained Earnings on its reports; total equity is the same. Ironbooks took "${name}" for QuickBooks' Retained Earnings account because its beginning balance fits that amount. If QuickBooks' Retained Earnings is another account, open Chart of Accounts, edit that account, set its Detail type to Retained Earnings, and import this report again.`,
          );
        }
        if (closed.carriedOver.length && closed.fyStart) {
          // QuickBooks never shows this. The usual reason is a fiscal year set differently here,
          // and then later reports would be read against the wrong year: say so now, on the
          // practice run too, while it is one setting to change.
          const one = closed.carriedOver.length === 1;
          warnings.push(
            `QuickBooks starts every income and expense account from zero on the first day of its fiscal year. In this report ${namedAccounts(closed.carriedOver)} ${one ? 'carries' : 'carry'} a balance across ${monthAndDay(closed.fyStart)}, ${closed.fyStart.getUTCFullYear()}, the first day of the fiscal year as it is set in Ironbooks. So either QuickBooks' fiscal year does not start on ${monthAndDay(closed.fyStart)} (then set Fiscal Year End under Preferences > Accounting before importing more), or QuickBooks does not treat ${one ? 'that account' : 'those accounts'} as income or expense.`,
          );
        }
        const before = closed.prior ? withPriorYearsClosed(allTimeBefore, closed.prior, closed.retainedId) : allTimeBefore;
        const lines: PostingLine[] = [];
        let net = Money.zero();
        // Income and expense accounts whose balance for this fiscal year the opening entry lowers.
        const lowered: string[] = [];
        for (const [id, target] of expectedBegin) {
          const inBooks = before.get(id) ?? Money.zero();
          const delta = target.minus(inBooks);
          if (delta.isZero()) continue;
          if (fyAccounts.isPnl(id) && !closed.carried.has(id) && !inBooks.isZero() && delta.isPositive() !== inBooks.isPositive()) lowered.push(id);
          net = net.plus(delta);
          lines.push({
            accountId: id,
            debit: delta.isPositive() ? toAmountString(delta) : null,
            credit: delta.isNegative() ? toAmountString(delta.negated()) : null,
            memo: 'QuickBooks beginning balance',
          });
        }
        if (!net.isZero()) {
          // Earlier years were imported and the report does not say where QuickBooks shows their
          // net income: that alone leaves the opening balances out by that amount.
          const retainedUnknown =
            !!closed.prior && !closed.prior.net.isZero() && !(closed.retainedId && expectedBegin.has(closed.retainedId));
          throw new ServiceError(
            'UNBALANCED',
            retainedUnknown
              ? `The opening balances would be out of balance by ${toAmountString(net)}. Earlier fiscal years are already imported, and Ironbooks could not tell which account in this report is QuickBooks' Retained Earnings (the account where QuickBooks keeps earlier years' profit). Open Chart of Accounts, edit that account, set its Detail type to Retained Earnings, and import this report again. If the report has no such account, the books may already contain a General Ledger import that overlaps this period: import periods in date order, starting with the earliest.`
              : `The opening balances would be out of balance by ${toAmountString(net)}. The books may already contain a General Ledger import that overlaps this period — import periods in date order, starting with the earliest.`,
          );
        }
        // Inside a fiscal year QuickBooks leaves Retained Earnings alone, and a period that was
        // skipped adds to the year's income and expenses. An opening entry that lowers them and
        // moves Retained Earnings is what the first day of QuickBooks' fiscal year looks like:
        // the fiscal year is probably set differently here. Not refused (a late change in
        // QuickBooks can look the same), but said, on the practice run too.
        const retainedMoves = !!closed.retainedId && lines.some((l) => l.accountId === closed.retainedId);
        if (closed.fyStart && closed.fyStart.getTime() !== utcDate(periodStart).getTime() && lowered.length && retainedMoves) {
          warnings.push(
            `The opening balances of this report take amounts off this fiscal year's ${namedAccounts(lowered)} in the books and change Retained Earnings. QuickBooks does that on the first day of its fiscal year, so its fiscal year may not start on ${monthAndDay(closed.fyStart)}, where Ironbooks has it. Check the first month of the fiscal year in QuickBooks' company information before importing this report: if it is another month, set Fiscal Year End under Preferences > Accounting first.`,
          );
        }
        if (lines.length) {
          const ref = `qbgl:open:${openDate}:${lines.map((l) => `${l.accountId}=${l.debit ?? `-${l.credit}`}`).sort().join(',')}`;
          const sourceRef = `qbgl:open:${openDate}:${hashShort(ref)}`;
          await postJournalEntry(tx, {
            date: utcDate(openDate),
            description: `QuickBooks opening balances as of ${openDate}`,
            reference: 'QB-OPEN',
            lines,
            sourceRef,
          });
          counts.openingEntryPosted = true;
        }
      }

      // ---- 5. Transactions ---------------------------------------------------------
      // Each line carries its QB Name as the journal line's customer / vendor / employee / other
      // name (QB GL "Name" column), so Sales by Customer, Expenses by Vendor and QuickReports work
      // for migrated periods. A/R lines only take a customer, A/P lines only a vendor; an A/R or
      // A/P row without its own name takes the transaction's name.
      const names = await loadQbNameResolver(tx);
      const roleOf = new Map(analysis.names.map((n) => [n.name.toLowerCase(), n.role as QbNameRole]));
      const acctById = new Map((await loadExistingAccounts(tx)).map((a) => [a.id, a]));
      const nameFor = (accountId: string, lineName: string, txnName: string) => {
        const side = controlSideOfAccount(acctById.get(accountId));
        const raw = lineName || (side ? txnName : '');
        if (!raw) return {};
        const r = names.resolve(raw, { side, prefer: roleOf.get(raw.toLowerCase()) ?? null });
        return r ? { entityType: r.entityType, entityId: r.entityId } : {};
      };
      const already = await existingRefs(tx, refsToLookUp(analysis.transactions));
      // Older entries (legacy sourceRefs) still in the books that made the run skip an entry of
      // which another older entry is gone: see leftOfOlderImport.
      const leftOfOlder = new Set<string>();
      for (const t of analysis.transactions) {
        if (isAlreadyImported(t, already)) {
          counts.entriesAlreadyImported++;
          const older = t.legacyRefs ?? [];
          if (!already.has(t.ref) && older.some((r) => !already.has(r))) {
            for (const r of older) if (already.has(r)) leftOfOlder.add(r);
          }
          continue;
        }
        const description = [
          `${t.type || 'Transaction'}${t.num ? ` #${t.num}` : ''}`,
          t.name ? ` — ${t.name}` : '',
          t.memo ? `: ${t.memo}` : '',
        ].join('');
        await postJournalEntry(tx, {
          date: utcDate(t.date),
          description,
          reference: t.num ? t.num.slice(0, 100) : null,
          sourceRef: t.ref,
          lines: t.lines.map((l) => ({
            accountId: bkIdOf.get(l.accountKey)!,
            ...nameFor(bkIdOf.get(l.accountKey)!, l.name, t.name),
            debit: Money.isZero(l.debit) ? null : l.debit,
            credit: Money.isZero(l.credit) ? null : l.credit,
            memo: [l.name && l.name !== t.name ? l.name : '', l.memo].filter(Boolean).join(' — ') || null,
            classId: classIdFor(l.className),
          })),
        });
        counts.entriesPosted++;
      }

      // ---- 6. Proof ------------------------------------------------------------------
      const asOf = endOfDay(periodEnd);
      const tbOf = new Map<string, Decimal>();
      const tbCompared = analysis.reference?.kind === 'trial-balance';
      if (tbCompared) {
        for (const a of p.accounts) {
          const id = bkIdOf.get(a.key)!;
          tbOf.set(id, (tbOf.get(id) ?? Money.zero()).plus(a.tbBalance ?? 0));
        }
      }
      // QuickBooks prints its Trial Balance with income and expense accounts for the fiscal year to
      // date and the earlier years' net income in Retained Earnings, so the imported books are read
      // the same way for that comparison (a GL spanning several fiscal years otherwise never matched).
      // An account the report carries into its fiscal year is not income or expense to QuickBooks,
      // on its Trial Balance either.
      const tbView = tbCompared
        ? await trialBalanceView(tx, asOf, (id) => fyAccounts.isPnl(id) && !closed.carried.has(id), closed.retainedId)
        : null;
      // The "In Ironbooks" figure of the Retained Earnings row holds net income that no entry posts
      // to that account: say so on the row, so it is not taken for the account's ledger balance.
      const retainedNote =
        closed.prior && !closed.prior.net.isZero() && closed.retainedId
          ? `Includes the earlier years' ${netIncomeWords(closed.prior.net)}. Ironbooks keeps that on the income and expense accounts and shows it as Retained Earnings on its reports.`
          : null;
      const buildProof = async (): Promise<GlProof> => {
        const allTime = await importedBalances(tx, asOf);
        // The report's ending balances are its beginning balances plus the period, so they leave
        // out the same earlier years the beginning balances did.
        const actual = closed.prior ? withPriorYearsClosed(allTime, closed.prior, closed.retainedId) : allTime;
        const tbActual = tbView ? await tbView(allTime) : null;
        const rows: GlProofRow[] = [...expectedEnd.entries()].map(([id, exp]) => {
          const act = actual.get(id) ?? Money.zero();
          const acct = allBk.get(id)!;
          const tb = tbCompared ? tbOf.get(id) ?? Money.zero() : null;
          const tbAct = tbActual ? tbActual.get(id) ?? Money.zero() : act;
          return {
            accountId: id,
            code: acct.code,
            name: acct.name,
            qbAccounts: qbNamesOf.get(id) ?? [],
            expected: toAmountString(exp),
            actual: toAmountString(act),
            difference: toAmountString(exp.minus(act)),
            trialBalance: tb ? toAmountString(tb) : null,
            trialBalanceDifference: tb ? toAmountString(tb.minus(tbAct)) : null,
            ...(retainedNote && id === closed.retainedId ? { note: retainedNote } : {}),
          };
        });
        rows.sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true }));
        const mismatches = rows.filter((r) => !Money.isZero(r.difference)).length;
        const tbMismatch =
          rows.some((r) => r.trialBalanceDifference !== null && !Money.isZero(r.trialBalanceDifference)) ||
          analysis.tbUnmatched.length > 0;
        const ledger = await ledgerTotals(tx, asOf);
        const suspenseRow = [...allBk.values()].find((a) => a.code === QB_SUSPENSE.code);
        const suspense = suspenseRow ? actual.get(suspenseRow.id) ?? Money.zero() : null;
        return {
          asOf: periodEnd,
          rows,
          allMatch: mismatches === 0,
          mismatches,
          trialBalanceCompared: tbCompared,
          trialBalanceMatches: tbCompared ? !tbMismatch : true,
          ledger: {
            debits: toAmountString(ledger.dr),
            credits: toAmountString(ledger.cr),
            balanced: ledger.dr.equals(ledger.cr),
          },
          suspense: suspense ? toAmountString(suspense) : null,
          tbUnmatched: analysis.tbUnmatched,
        };
      };
      let proof = await buildProof();
      let variancePosted: string | null = null;

      // A Trial Balance difference can't be "accepted": the ledger already equals the GL report, so a
      // TB that disagrees means the two exports don't describe the same books (date, basis, filters).
      const tbRollback = (): Rollback =>
        new Rollback({
          ok: false,
          dryRun,
          rolledBack: true,
          message: `Nothing was saved: your QuickBooks Trial Balance doesn't agree with the General Ledger report${proof.allMatch ? ', even though every account matches the General Ledger' : ''}. Make sure both reports are for the same date and the same basis (accrual or cash), with no filters, then try again — or import without the Trial Balance.`,
          proof,
          counts,
          review: analysis.review,
          variancePosted: null,
          importId: null,
          warnings,
        });

      if (!proof.allMatch && !input.acceptVariance) {
        const what = `${proof.mismatches} account(s) don't match the report`;
        const laterDay = laterOpening?.date.toISOString().slice(0, 10);
        const orderHint = !laterOpening
          ? ''
          : laterOpening.nothingBefore
            ? ` The books already hold opening balances dated ${laterDay} from the General Ledger import of a later period, so this period's amounts are counted twice. Import periods in date order, starting with the earliest.`
            : ` The General Ledger import of a later period already posted opening balances dated ${laterDay} to bring the books in line with QuickBooks as of that day. If this report was exported again after a change in QuickBooks, that change is now counted twice.`;
        throw new Rollback({
          ok: false,
          dryRun,
          rolledBack: true,
          message: `Nothing was saved: ${what}.${await leftOfOlderImport(tx, [...leftOfOlder])}${orderHint} Review the differences${analysis.review.length ? ` and the ${analysis.review.length} transaction(s) that couldn't be matched` : ''}, or choose to post the difference to "${QB_SUSPENSE.name}" so you can sort it out later.`,
          proof,
          counts,
          review: analysis.review,
          variancePosted: null,
          importId: null,
          warnings,
        });
      }
      if (!proof.allMatch && input.acceptVariance) {
        // The user explicitly accepted: move each difference to the suspense account.
        let suspense = [...allBk.values()].find((a) => a.code === QB_SUSPENSE.code);
        if (!suspense) {
          const created = await createAccount(tx, {
            code: QB_SUSPENSE.code,
            name: QB_SUSPENSE.name,
            type: 'equity',
            subtype: 'owners_equity',
            description: 'Differences accepted during a QuickBooks General Ledger import. Review and reclassify.',
          });
          suspense = { ...created, type: String(created.type), subtype: String(created.subtype) };
          allBk.set(created.id, suspense);
        }
        const lines: PostingLine[] = [];
        let offset = Money.zero();
        let gross = Money.zero();
        for (const r of proof.rows) {
          const d = Money.of(r.difference);
          if (d.isZero()) continue;
          offset = offset.plus(d);
          gross = gross.plus(d.abs());
          lines.push({
            accountId: r.accountId,
            debit: d.isPositive() ? toAmountString(d) : null,
            credit: d.isNegative() ? toAmountString(d.negated()) : null,
            memo: 'Difference vs QuickBooks report (accepted for review)',
          });
        }
        if (!offset.isZero()) {
          lines.push({
            accountId: suspense.id,
            debit: offset.isNegative() ? toAmountString(offset.negated()) : null,
            credit: offset.isPositive() ? toAmountString(offset) : null,
            memo: 'QuickBooks import difference — review',
          });
        }
        if (lines.length >= 2) {
          await postJournalEntry(tx, {
            date: utcDate(periodEnd),
            description: `QuickBooks import differences moved to ${QB_SUSPENSE.name}`,
            reference: 'QB-VARIANCE',
            lines,
            sourceRef: `qbgl:variance:${periodEnd}:${hashShort(JSON.stringify(lines))}`,
          });
          variancePosted = toAmountString(gross);
        }
        proof = await buildProof();
      }
      if (!proof.trialBalanceMatches) throw tbRollback();
      // The proof counts imported entries only. Every OTHER posted entry in the same accounts —
      // at ANY date (IIF opening balances are dated the import day, long after the GL period) —
      // would sit on top of the QuickBooks history and double those balances. Refuse unless the
      // user explicitly confirmed; then say so plainly in the result.
      const existingEntries = await nonGlEntriesIn(tx, proof.rows.map((r) => r.accountId));
      if (existingEntries.length) {
        const list = describeExistingEntries(existingEntries, 5);
        if (!input.acceptExistingEntries) {
          throw new Rollback({
            ok: false,
            dryRun,
            rolledBack: true,
            message: `Nothing was saved: ${existingEntries.length} account(s) this report posts to already hold entries that did not come from a General Ledger import, so their balances would be counted twice: ${list}. Remove those entries first (for IIF opening balances: void the "Opening balance for …" entries), map those QuickBooks accounts to new accounts, or confirm that you want to import anyway.`,
            proof,
            counts,
            review: analysis.review,
            variancePosted: null,
            importId: null,
            warnings,
            existingEntries,
          });
        }
        warnings.push(
          `${existingEntries.length} account(s) also hold entries that weren't part of this import, so their balance in Ironbooks differs from QuickBooks: ${describeExistingEntries(existingEntries, 50)}.`,
        );
      }
      if (!proof.ledger.balanced) {
        // Impossible through postJournalEntry — refuse loudly rather than save a broken ledger.
        throw new ServiceError('UNBALANCED', 'The ledger would be out of balance after this import. Nothing was saved.');
      }

      const result: GlImportResult = {
        ok: true,
        dryRun,
        rolledBack: dryRun,
        message: dryRun
          ? `Dry run passed: every account matches${variancePosted ? ` after moving ${variancePosted} to ${QB_SUSPENSE.name}` : ''}${existingEntries.length ? `, but ${existingEntries.length} account(s) also hold other entries you chose to keep (see the warnings)` : ''}. Nothing was saved yet.`
          : `Imported ${counts.entriesPosted} transaction(s). Every account matches the QuickBooks report${variancePosted ? ` after moving ${variancePosted} to ${QB_SUSPENSE.name}` : ''}${existingEntries.length ? ` in what this import brought in, but ${existingEntries.length} account(s) also hold other entries you chose to keep (see the warnings)` : ''}.`,
        proof,
        counts,
        review: analysis.review,
        variancePosted,
        importId: null,
        warnings,
        existingEntries,
      };
      if (dryRun) throw new Rollback(result);

      const [rec] = await tx.db
        .insert(qbGlImports)
        .values({
          companyId: tx.companyId,
          fileName: input.file.name.slice(0, 255) || 'General Ledger',
          periodStart: periodStart ? utcDate(periodStart) : null,
          periodEnd: utcDate(periodEnd),
          entriesPosted: counts.entriesPosted,
          entriesSkipped: counts.entriesAlreadyImported,
          accountsCreated: counts.accountsCreated,
          varianceAmount: variancePosted,
          proof: { proof, counts, review: analysis.review.slice(0, 200) } as unknown as Record<string, unknown>,
          createdBy: tx.userId,
        })
        .returning();
      await writeAudit(tx, {
        action: 'create',
        entityType: 'qb_gl_import',
        entityId: rec.id,
        newValues: { file: input.file.name, periodStart, periodEnd, counts, variancePosted },
      });
      result.importId = rec.id;
      return result;
    });
    if (!done.dryRun && done.ok && done.counts.entriesPosted > 0) await learnFromImport(ctx, done);
    return done;
  } catch (err) {
    if (err instanceof Rollback) return err.result;
    // A value the books cannot hold (a 300-character account or class name, an amount past the
    // ledger's limit): the transaction rolled back — say so plainly instead of answering 500.
    if (isDataException(err)) {
      throw validation(`Nothing was saved: ${dataExceptionMessage(err)} Check the account, class and name columns of the report.`);
    }
    throw err;
  }
}

/**
 * After an import: the learned categorizer trains on the imported history and the bank-rule
 * offers it produces are counted for the result (lib/services/historyPatterns.ts). Best effort —
 * the books are already saved; a hiccup here must not turn a finished import into an error.
 */
async function learnFromImport(ctx: ServiceContext, done: GlImportResult): Promise<void> {
  try {
    await retrainModel(ctx);
  } catch (err) {
    console.warn('[qb-import] categorizer retrain after import failed:', err instanceof Error ? err.message : err);
  }
  try {
    done.counts.payeePatterns = (await ruleOffers(ctx)).length;
  } catch (err) {
    console.warn('[qb-import] rule offers after import failed:', err instanceof Error ? err.message : err);
  }
}

/** Short stable hash for sourceRef suffixes (per-company, so 96 bits is plenty). */
function hashShort(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 24);
}

export async function listGlImports(ctx: ServiceContext) {
  return ctx.db
    .select()
    .from(qbGlImports)
    .where(eq(qbGlImports.companyId, ctx.companyId))
    .orderBy(desc(qbGlImports.createdAt));
}
