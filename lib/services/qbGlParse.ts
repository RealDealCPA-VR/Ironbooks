/**
 * QuickBooks General Ledger → balanced transactions (pure; no DB).
 *
 * Pipeline (each step unit-tested in qbGlParse.test.ts):
 *   1. parseGlGrid()      grid rows (lib/services/qbGlFiles.ts) → GlReport: the account tree
 *                         (numbers, names, 'Parent:Child' nesting from indentation / Total rows /
 *                         full-path labels), every transaction row under the account it appears
 *                         in, Beginning Balance / header balances, Total rows, the final TOTAL.
 *   2. parseReference*()  optional QB Account List / Trial Balance / IIF export → exact account
 *                         types and/or as-of balances for the reconciliation proof.
 *   3. analyzeGl()        resolves each account's QB type (reference > user override > parent >
 *                         heuristics: section order, number ranges, names, running-balance sign,
 *                         transaction types), converts every balance to a debit-positive figure,
 *                         self-checks the report (each account rolls forward to its Total row;
 *                         beginning and ending balances each net to zero across the ledger), and
 *                         rebuilds balanced double-entry transactions from the per-account
 *                         lines. Lines that cannot be paired into a balanced entry go to a
 *                         review list — they are never forced or silently posted.
 *
 * Money is decimal.js throughout (lib/money.ts); amounts leave this module as 2dp strings.
 * Debit-positive ("dr") convention: +100 = 100 debit balance, -100 = 100 credit balance.
 */
import { createHash } from 'node:crypto';
import type Decimal from 'decimal.js';
import { MAX_LEDGER_AMOUNT, Money, toAmountString } from '@/lib/money';
import { ServiceError } from './_base';
import { plainAmountText, type GridRow, type GridSheet } from './qbGlFiles';
import { parseIIF } from './qbImport';

// ---------------------------------------------------------------------------
// QuickBooks account types
// ---------------------------------------------------------------------------

/** QB Desktop account types, in the order QB lists them on every report. */
export const QB_ACCOUNT_TYPES = [
  'Bank',
  'Accounts Receivable',
  'Other Current Asset',
  'Fixed Asset',
  'Other Asset',
  'Accounts Payable',
  'Credit Card',
  'Other Current Liability',
  'Long Term Liability',
  'Equity',
  'Income',
  'Cost of Goods Sold',
  'Expense',
  'Other Income',
  'Other Expense',
] as const;
export type QbAccountType = (typeof QB_ACCOUNT_TYPES)[number];

const DEBIT_NORMAL_QB = new Set<QbAccountType>([
  'Bank',
  'Accounts Receivable',
  'Other Current Asset',
  'Fixed Asset',
  'Other Asset',
  'Cost of Goods Sold',
  'Expense',
  'Other Expense',
]);

export function isDebitNormal(t: QbAccountType): boolean {
  return DEBIT_NORMAL_QB.has(t);
}

const QB_TYPE_ALIASES: Record<string, QbAccountType> = {
  bank: 'Bank',
  accountsreceivable: 'Accounts Receivable',
  ar: 'Accounts Receivable',
  othercurrentasset: 'Other Current Asset',
  ocasset: 'Other Current Asset',
  fixedasset: 'Fixed Asset',
  fixasset: 'Fixed Asset',
  otherasset: 'Other Asset',
  oasset: 'Other Asset',
  accountspayable: 'Accounts Payable',
  ap: 'Accounts Payable',
  creditcard: 'Credit Card',
  ccard: 'Credit Card',
  othercurrentliability: 'Other Current Liability',
  ocliab: 'Other Current Liability',
  longtermliability: 'Long Term Liability',
  ltliab: 'Long Term Liability',
  equity: 'Equity',
  income: 'Income',
  inc: 'Income',
  costofgoodssold: 'Cost of Goods Sold',
  cogs: 'Cost of Goods Sold',
  expense: 'Expense',
  exp: 'Expense',
  otherincome: 'Other Income',
  exinc: 'Other Income',
  otherexpense: 'Other Expense',
  exexp: 'Other Expense',
};

/** Normalise a QB type as written in an Account List / IIF ('Other Current Asset', 'OCASSET'). */
export function normalizeQbType(raw: string | undefined | null): QbAccountType | null {
  const key = (raw ?? '').toLowerCase().replace(/[^a-z]/g, '');
  return QB_TYPE_ALIASES[key] ?? null;
}

/** Ironbooks account type + subtype for a QB account type (name refines a few subtypes). */
export function toBookkeeperType(
  qbType: QbAccountType,
  name = '',
): { type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'; subtype: string } {
  const n = name.toLowerCase();
  switch (qbType) {
    case 'Bank':
      return { type: 'asset', subtype: /saving|money market/.test(n) ? 'savings' : 'checking' };
    case 'Accounts Receivable':
      return { type: 'asset', subtype: 'accounts_receivable' };
    case 'Other Current Asset':
      return {
        type: 'asset',
        subtype: /inventory/.test(n) ? 'inventory' : /undeposited/.test(n) ? 'undeposited_funds' : 'other_current_asset',
      };
    case 'Fixed Asset':
      return { type: 'asset', subtype: 'fixed_assets' };
    case 'Other Asset':
      return { type: 'asset', subtype: 'other_asset' };
    case 'Accounts Payable':
      return { type: 'liability', subtype: 'accounts_payable' };
    case 'Credit Card':
      return { type: 'liability', subtype: 'credit_card' };
    case 'Other Current Liability':
      return { type: 'liability', subtype: 'other_current_liability' };
    case 'Long Term Liability':
      return { type: 'liability', subtype: 'long_term_liability' };
    case 'Equity':
      return { type: 'equity', subtype: /retained earnings/.test(n) ? 'retained_earnings' : 'owners_equity' };
    case 'Income':
      return { type: 'revenue', subtype: /service|consult|fee/.test(n) ? 'service_revenue' : 'sales' };
    case 'Other Income':
      return { type: 'revenue', subtype: 'other_income' };
    case 'Cost of Goods Sold':
      return { type: 'expense', subtype: 'cost_of_goods_sold' };
    case 'Expense':
      return {
        type: 'expense',
        subtype: /payroll|wage|salar/.test(n) ? 'payroll' : /\btax/.test(n) ? 'taxes' : 'operating_expenses',
      };
    case 'Other Expense':
      return { type: 'expense', subtype: 'other_expense' };
  }
}

// ---------------------------------------------------------------------------
// Cell value helpers
// ---------------------------------------------------------------------------

/**
 * Parse a QB amount: '1,234.56', '(1,234.56)', '-1,234.56', '1,234.56-', '$5.00', and raw
 * spreadsheet numbers ('1234.5599999999999' → 1234.56). Also read: a Unicode minus ('−1,234.56')
 * and a currency mark before or after the number ('CA$1,234.56', '€5.00', '5.00 USD'; see
 * plainAmountText). Returns null (never throws) for an empty cell, for text that is not an
 * amount, and for a number larger than the books can hold.
 */
export function parseAmount(raw: string | null | undefined): Decimal | null {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  s = plainAmountText(s).replace(/\$/g, '');
  // A comma only as the US thousands separator (1,234.56). A decimal comma — a report re-saved by
  // Excel in a French-Canadian or European locale ("1 234,56") — is not read as 123456.
  if (s.includes(',') && !/^[(+-]?\d{1,3}(,\d{3})+(\.\d*)?[)-]?$/.test(s)) return null;
  s = s.replace(/,/g, '');
  let negatives = 0;
  if (s.startsWith('(') && s.endsWith(')')) {
    negatives++;
    s = s.slice(1, -1);
  }
  if (s.endsWith('-')) {
    negatives++;
    s = s.slice(0, -1);
  }
  if (s.startsWith('-')) {
    negatives++;
    s = s.slice(1);
  }
  // Brackets around a minus, or a minus at both ends ("(-5)", "-5-"): QuickBooks writes neither,
  // and reading two negatives as a positive could turn a credit into a debit. Not an amount.
  if (negatives > 1) return null;
  if (s.startsWith('+')) s = s.slice(1);
  // At most three exponent digits (a spreadsheet number never goes past e±308): "1e3000000" would
  // be written out as three million digits, and a larger one would use up all the memory.
  if (!/^(\d+\.?\d*|\.\d+)(e[-+]?\d{1,3})?$/i.test(s)) return null;
  const d = Money.round2(s);
  if (d.abs().greaterThan(MAX_LEDGER_AMOUNT)) return null;
  return negatives ? d.negated() : d;
}

/**
 * True for money written with a decimal comma ("1 234,56", "1.234,56", "(12,50)"): what Excel
 * writes when a QuickBooks export is re-saved in a French-Canadian or European locale. parseAmount
 * does not read those (it used to read "1 234,56" as 123456), so a report holding them is refused.
 */
export function isDecimalCommaAmount(raw: string | null | undefined): boolean {
  const s = String(raw ?? '').trim();
  return /^[(+-]?\$?\s?\d{1,3}([ .  ]\d{3})*,\d{1,2}\s?\$?\)?-?$/.test(s) || /^[(+-]?\d+,\d{1,2}\)?-?$/.test(s);
}

/** Figure dash, en dash, em dash and horizontal bar (U+2012 to U+2015), typed or pasted for "-". */
const LONG_DASHES = [0x2012, 0x2013, 0x2014, 0x2015].map((c) => String.fromCharCode(c)).join('');
const BLANK_AMOUNT = new RegExp(`^[-${LONG_DASHES}$€£]*$`);

/**
 * True for an amount cell that holds something parseAmount cannot read ("12abc", "R 1,200.00").
 * A cell holding only a dash or a currency sign is an empty amount, not an unreadable one: Excel's
 * accounting format prints a zero as "-", and a CSV saved from Excel keeps it (" $ -   "). Nor is a
 * page number ("Page 1", "2 of 5"): a PDF's footer can put one under the Balance column, on the
 * same line as a footer note at the left margin that reads like an account heading.
 */
function isUnreadableAmount(raw: string): boolean {
  const s = raw.trim();
  if (!s || parseAmount(s) !== null) return false;
  return !BLANK_AMOUNT.test(plainAmountText(s)) && !FOOTER_TEXT.test(s);
}

/** Parse a QB date cell ('01/15/2024', '1/5/24', '25/03/2026', '2024-01-15') → 'YYYY-MM-DD', or null. */
export function parseQbDate(raw: string | null | undefined, order: 'mdy' | 'dmy' = 'mdy'): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  let y: number;
  let m: number;
  let d: number;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s);
  if (match) {
    y = Number(match[1]);
    m = Number(match[2]);
    d = Number(match[3]);
  } else {
    match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(s);
    if (!match) return null;
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (a > 12 && b <= 12) {
      d = a;
      m = b;
    } else if (b > 12 && a <= 12) {
      m = a;
      d = b;
    } else if (order === 'dmy') {
      d = a;
      m = b;
    } else {
      m = a;
      d = b;
    }
    y = Number(match[3]);
    if (match[3].length === 2) y += y < 50 ? 2000 : 1900;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

function monthIndex(word: string): number {
  const w = word.toLowerCase();
  return MONTHS.findIndex((m) => m.startsWith(w.slice(0, 3)));
}

function isoOf(y: number, m: number, d: number): string {
  return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
}

/** isoOf for a day printed in a label: null when the month has no such day ("June 31"). */
function isoOfDay(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : null;
}

/** Month (0-11) of a month's full name or usual short form ("Dec", "Sept."), else -1. */
function exactMonthIndex(word: string): number {
  const w = word.toLowerCase().replace(/\.$/, '');
  return MONTHS.findIndex((m) => m === w || m.slice(0, 3) === w || (m === 'september' && w === 'sept'));
}

/** Day before an ISO date. */
export function dayBefore(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Read the report period from QB's title block: 'January 1 through December 31, 2024',
 * 'January 1, 2023 through June 30, 2024', 'January through December 2024',
 * '07/01/2024 - 12/31/2024', 'As of December 31, 2024', 'December 1 - 15, 2028', 'January 2024'.
 * A label naming a day its month does not have ('June 31') is not read.
 */
export function parsePeriodLabel(text: string): { start?: string; end?: string } | null {
  const t = text.replace(/\s+/g, ' ').trim();
  // A hyphen, an en dash or an em dash (the last one was not read before).
  const sep = '(?:through|thru|to|-|–|—)';
  let m = new RegExp(
    `([A-Za-z]+) (\\d{1,2})(?:, (\\d{4}))? ${sep} ([A-Za-z]+) (\\d{1,2}), (\\d{4})`,
    'i',
  ).exec(t);
  if (m && monthIndex(m[1]) >= 0 && monthIndex(m[4]) >= 0) {
    const endY = Number(m[6]);
    const startY = m[3] ? Number(m[3]) : endY;
    // A day its month does not have ("June 31") used to roll into the next month (July 1): the
    // label is not a period we can trust.
    const start = isoOfDay(startY, monthIndex(m[1]), Number(m[2]));
    const end = isoOfDay(endY, monthIndex(m[4]), Number(m[5]));
    return start && end ? { start, end } : null;
  }
  m = new RegExp(`([A-Za-z]+)(?: (\\d{4}))? ${sep} ([A-Za-z]+) (\\d{4})`, 'i').exec(t);
  if (m && monthIndex(m[1]) >= 0 && monthIndex(m[3]) >= 0) {
    const endY = Number(m[4]);
    const startY = m[2] ? Number(m[2]) : endY;
    const endM = monthIndex(m[3]);
    return { start: isoOf(startY, monthIndex(m[1]), 1), end: isoOf(endY, endM + 1, 0) };
  }
  m = new RegExp(`(\\d{1,2}/\\d{1,2}/\\d{2,4}) ?${sep} ?(\\d{1,2}/\\d{1,2}/\\d{2,4})`, 'i').exec(t);
  if (m) {
    const start = parseQbDate(m[1]);
    const end = parseQbDate(m[2]);
    if (start && end) return { start, end };
  }
  // ISO range: '2024-01-01 to 2024-12-31'
  m = new RegExp(`(\\d{4}-\\d{2}-\\d{2}) ?${sep} ?(\\d{4}-\\d{2}-\\d{2})`, 'i').exec(t);
  if (m) {
    const start = parseQbDate(m[1]);
    const end = parseQbDate(m[2]);
    if (start && end) return { start, end };
  }
  // Day-first named month range: '1 January 2024 through 31 December 2024'
  m = new RegExp(
    `(\\d{1,2}) ([A-Za-z]+)(?:,? (\\d{4}))? ${sep} (\\d{1,2}) ([A-Za-z]+),? (\\d{4})`,
    'i',
  ).exec(t);
  if (m && exactMonthIndex(m[2]) >= 0 && exactMonthIndex(m[5]) >= 0) {
    const endY = Number(m[6]);
    const startY = m[3] ? Number(m[3]) : endY;
    const start = isoOfDay(startY, exactMonthIndex(m[2]), Number(m[1]));
    const end = isoOfDay(endY, exactMonthIndex(m[5]), Number(m[4]));
    return start && end ? { start, end } : null;
  }
  m = /as of ([A-Za-z]+) (\d{1,2}), (\d{4})/i.exec(t);
  if (m && monthIndex(m[1]) >= 0) {
    const end = isoOfDay(Number(m[3]), monthIndex(m[1]), Number(m[2]));
    return end ? { end } : null;
  }
  m = /as of (\d{1,2}) ([A-Za-z]+),? (\d{4})/i.exec(t);
  if (m && exactMonthIndex(m[2]) >= 0) {
    const end = isoOfDay(Number(m[3]), exactMonthIndex(m[2]), Number(m[1]));
    return end ? { end } : null;
  }
  m = /as of (\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})/i.exec(t);
  if (m) {
    const end = parseQbDate(m[1]);
    if (end) return { end };
  }
  // The two forms below come last, so every label read by the ones above reads as it did. They
  // take a month's name only as written in full or in its usual short form (exactMonthIndex).
  // Days within one month: 'December 1 - 15, 2028'.
  m = new RegExp(`([A-Za-z]+)\\.? (\\d{1,2}) ?${sep} ?(\\d{1,2}), (\\d{4})`, 'i').exec(t);
  if (m && exactMonthIndex(m[1]) >= 0) {
    const month = exactMonthIndex(m[1]);
    const start = isoOfDay(Number(m[4]), month, Number(m[2]));
    const end = isoOfDay(Number(m[4]), month, Number(m[3]));
    return start && end && start <= end ? { start, end } : null;
  }
  // One whole month, the label being nothing else: 'January 2024'.
  m = /^([A-Za-z]+)\.? (\d{4})$/.exec(t);
  if (m && exactMonthIndex(m[1]) >= 0) {
    const month = exactMonthIndex(m[1]);
    return { start: isoOf(Number(m[2]), month, 1), end: isoOf(Number(m[2]), month + 1, 0) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Account labels
// ---------------------------------------------------------------------------

/** '10100 · Checking' → { number: '10100', name: 'Checking' }; 'Checking' → { name }. */
export function parseAccountLabel(label: string): { number?: string; name: string } {
  const s = label.replace(/\s+/g, ' ').trim();
  let m = /^([A-Za-z0-9][\w.\-]*)\s*[·•·•�]\s*(.+)$/.exec(s);
  if (m) return { number: m[1], name: m[2].trim() };
  m = /^(\d[\d.\-]*)\s+-\s+(.+)$/.exec(s);
  if (m) return { number: m[1], name: m[2].trim() };
  return { name: s };
}

/** Comparable form of a label/segment: lowercase, single spaces, one separator glyph. */
export function normLabel(s: string): string {
  return s
    .replace(/[·•·•�]/g, '·')
    .replace(/\s*·\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Split a full-path label ('60000 · Automobile:60100 · Fuel') into parsed segments. */
export function parseAccountPath(label: string): Array<{ number?: string; name: string; label: string }> {
  return label
    .split(':')
    .map((seg) => seg.trim())
    .filter(Boolean)
    .map((seg) => ({ ...parseAccountLabel(seg), label: seg }));
}

// ---------------------------------------------------------------------------
// GL report model
// ---------------------------------------------------------------------------

export interface GlLine {
  accountKey: string;
  /** 1-based row number in the source grid (for messages). */
  row: number;
  type: string;
  date: string;
  num: string;
  adj: boolean;
  name: string;
  memo: string;
  className: string;
  split: string;
  transId: string;
  /** Debit/Credit report variant (2dp strings, '0.00' when blank). */
  debit: string;
  credit: string;
  /** 'Amount' report variant: signed amount as printed. */
  amount: string | null;
  /** Running balance as printed (null when the column is absent/blank). */
  balance: string | null;
}

export interface GlTotals {
  debit: string | null;
  credit: string | null;
  amount: string | null;
  balance: string | null;
}

export interface GlAccount {
  key: string;
  label: string;
  number?: string;
  name: string;
  /** Names only, 'Parent:Child'. */
  fullName: string;
  parentKey?: string;
  depth: number;
  order: number;
  /** Created from a full-path label without its own heading row. */
  implicit?: boolean;
  /** Heading appeared inside its parent's section (so the parent's Total includes it). */
  nested?: boolean;
  /** Balance printed on the account heading row (QB Desktop style). */
  headerBalance: string | null;
  /** Balance on an explicit 'Beginning Balance' row. */
  beginningRow: string | null;
  total: GlTotals | null;
  lines: GlLine[];
}

export interface GlReport {
  title: string[];
  companyName?: string;
  period: { start?: string; end?: string; label?: string };
  columns: { debitCredit: boolean; amount: boolean; balance: boolean; transId: boolean };
  accounts: GlAccount[];
  grandTotal: GlTotals | null;
  errors: string[];
  warnings: string[];
  /**
   * Set for a General Ledger in QuickBooks Online's layout ("Total for X" rows), read since 1.8.15.
   * Its Total rows print no ending balance: each account's was worked out from its rows.
   */
  source?: 'quickbooks-online';
}

type ColName =
  | 'type' | 'date' | 'num' | 'adj' | 'name' | 'memo' | 'class' | 'split'
  | 'debit' | 'credit' | 'amount' | 'balance' | 'transId';

const HEADER_NAMES: Record<string, ColName> = {
  type: 'type',
  'transaction type': 'type',
  date: 'date',
  num: 'num',
  no: 'num',
  number: 'num',
  'ref no': 'num',
  adj: 'adj',
  name: 'name',
  'source name': 'name',
  memo: 'memo',
  'memo/description': 'memo',
  description: 'memo',
  class: 'class',
  split: 'split',
  'split account': 'split',
  debit: 'debit',
  credit: 'credit',
  amount: 'amount',
  balance: 'balance',
  'trans #': 'transId',
  'trans no': 'transId',
  'trans': 'transId',
  'transaction #': 'transId',
};

function headerKey(cell: string): ColName | undefined {
  const k = cell.trim().toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ');
  return HEADER_NAMES[k];
}

function isGlHeader(cells: string[]): boolean {
  const names = new Set(cells.map(headerKey).filter(Boolean));
  return names.has('type') && names.has('date') && (names.has('debit') || names.has('amount'));
}

const SPLIT_MARKER = /^-+\s*split\s*-+$/i;
export function isSplitMarker(s: string): boolean {
  return SPLIT_MARKER.test(s.trim());
}

const BEGINNING = /^beginning balance$/i;
const AMOUNT_COLUMNS = ['debit', 'credit', 'amount', 'balance'] as const;
/** Rows with an unreadable amount are listed one by one up to this many; the rest are counted. */
const MAX_UNREADABLE_ROWS_LISTED = 10;
const FOOTER_TEXT = /^(page\s*\d+(\s*(of|\/)\s*\d+)?|\d+\s*of\s*\d+)$/i;
/**
 * The one error for a General Ledger exported from QuickBooks Online. It names no other report to
 * use instead: no QuickBooks Online export has been read by any reader here.
 */
export const ONLINE_LEDGER_NOT_READ =
  'This General Ledger looks like it comes from QuickBooks Online (its total rows read "Total for …"). Ironbooks reads the General Ledger report of QuickBooks Desktop. It cannot read the one from QuickBooks Online, so this file cannot be imported.';

function amountStr(d: Decimal | null): string | null {
  return d ? toAmountString(d) : null;
}

/**
 * Parse a QuickBooks General Ledger grid. Never throws for a malformed row: anything that
 * cannot be understood but carries money becomes a blocking `errors` entry (so nothing is
 * silently lost); harmless oddities become `warnings`.
 */
export function parseGlGrid(rows: GridRow[], titleRows = 0): GlReport {
  const headerIdx = rows.findIndex((r) => isGlHeader(r.cells));
  if (headerIdx < 0) {
    throw new ServiceError(
      'VALIDATION',
      "We couldn't find the General Ledger column headings (Type, Date, … Debit, Credit). Make sure this is QuickBooks' General Ledger report (Reports → Accountant & Taxes → General Ledger).",
    );
  }
  const header = rows[headerIdx].cells;
  const col: Partial<Record<ColName, number>> = {};
  header.forEach((cell, i) => {
    const k = headerKey(cell);
    if (k && col[k] === undefined) col[k] = i;
  });
  if (col.debit !== undefined && col.credit === undefined) {
    // Without Credit every credit would read as 0, and the report would be turned down further on
    // for reasons (missing accounts, totals that don't match) that are not the real one. An Amount
    // column beside Debit does not help: Amount is read only when there is no Debit column.
    throw new ServiceError(
      'VALIDATION',
      'The report has a Debit column but no Credit column. In QuickBooks, Customize Report → Display: tick Credit, then export it again.',
    );
  }
  const firstDataCol = Math.min(...Object.values(col).filter((v): v is number => v !== undefined));

  const title = rows
    .slice(0, headerIdx)
    .map((r) => r.cells.map((c) => c.trim()).filter(Boolean).join(' '))
    .filter(Boolean);
  const report: GlReport = {
    title,
    companyName: title[0],
    period: {},
    columns: {
      debitCredit: col.debit !== undefined && col.credit !== undefined,
      amount: col.amount !== undefined && col.debit === undefined,
      balance: col.balance !== undefined,
      transId: col.transId !== undefined,
    },
    accounts: [],
    grandTotal: null,
    errors: [],
    warnings: [],
  };
  for (const t of title) {
    const p = parsePeriodLabel(t);
    if (p) {
      report.period = { ...p, label: t };
      break;
    }
  }
  const titleSet = new Set(title.map((t) => t.toLowerCase()));

  const get = (cells: string[], name: ColName): string => {
    const i = col[name];
    return i === undefined ? '' : (cells[i] ?? '').trim();
  };
  // Label = first non-empty cell left of the first data column; level = its column (and
  // leading spaces), or the x position for PDF rows.
  const labelOf = (row: GridRow): { text: string; level: number } | null => {
    for (let i = 0; i < Math.max(firstDataCol, 0); i++) {
      const raw = row.cells[i] ?? '';
      if (raw.trim()) {
        const spaces = raw.length - raw.trimStart().length;
        return { text: raw.trim(), level: row.indent ?? i * 1000 + spaces };
      }
    }
    return null;
  };

  // Does indentation distinguish nesting levels in this file? (If every heading sits at the
  // same level, nesting comes from the Total rows alone.)
  const headingLevels = new Set<number>();
  // Where each "Total …" label sits (row indexes, by normalised label): see totalRowAfter below.
  const totalRowsAt = new Map<string, number[]>();
  /** Every heading label, and the last segment of each, normalised (for the layout check below). */
  const headingNames = new Set<string>();
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const l = labelOf(rows[i]);
    if (!l || parseQbDate(get(rows[i].cells, 'date'))) continue;
    if (/^total\b/i.test(l.text)) {
      const k = normLabel(l.text);
      const at = totalRowsAt.get(k);
      if (at) at.push(i);
      else totalRowsAt.set(k, [i]);
    } else if (!BEGINNING.test(l.text)) {
      headingLevels.add(l.level);
      headingNames.add(normLabel(l.text));
      headingNames.add(normLabel(l.text.split(':').pop() ?? l.text));
    }
  }
  const indentInformative = headingLevels.size > 1;
  /**
   * QuickBooks Online's layout: its Total rows read "Total for X" (or "Total for X with
   * sub-accounts" on a parent) under a heading X, where QuickBooks Desktop's read "Total X". A
   * report is read the QuickBooks Online way only when some Total row is worded so and none closes
   * a heading the Desktop way: a Desktop report with one stray "Total for X" row, or with an
   * account really named "for Rent" (its Total row reads "Total for Rent"), is read as before.
   */
  const ONLINE_TOTAL = /^for\s+(\S.*?)(\s+with\s+sub-?accounts)?$/i;
  let onlineWorded = 0;
  let desktopWorded = 0;
  for (const k of totalRowsAt.keys()) {
    const rest = k.replace(/^total\s*/, '');
    if (!rest) continue;
    if (headingNames.has(rest)) desktopWorded++;
    else {
      const m = ONLINE_TOTAL.exec(rest);
      if (m && headingNames.has(normLabel(m[1]))) onlineWorded++;
    }
  }
  const onlineLayout = onlineWorded > 0 && desktopWorded === 0;
  /** Index of the first row after row `i` whose label is `labelText` (a "Total …" label). */
  const totalRowAfter = (labelText: string, i: number): number | undefined =>
    totalRowsAt.get(normLabel(labelText))?.find((at) => at > i);

  const byKey = new Map<string, GlAccount>();
  const stack: Array<{ acct: GlAccount; level: number }> = [];
  let lastLine: GlLine | null = null;
  let unreadableRows = 0;
  // Total rows worded the way QuickBooks Online words them ("Total for Checking" under "Checking"),
  // and Total rows that closed their account the way QuickBooks Desktop words them.
  let onlineTotalRows = 0;
  let desktopTotalRows = 0;
  /** Total rows of a QuickBooks Online report that closed their account (onlineLayout). */
  let onlineTotalsRead = 0;

  /**
   * QuickBooks Online: an account's own ending balance, as the report prints balances (in the
   * account's own direction, as its running Balance column): its last running balance; else, with
   * no balance on its rows, its beginning balance plus its rows' amounts (QuickBooks Online prints
   * those in the same direction). An account with neither rows nor a beginning balance holds
   * nothing. Null when the report does not say.
   */
  const onlineOwnEnding = (a: GlAccount): Decimal | null => {
    const last = [...a.lines].reverse().find((l) => l.balance !== null);
    if (last) return Money.of(last.balance!);
    const begin = a.beginningRow ?? a.headerBalance;
    if (!a.lines.length) return begin !== null ? Money.of(begin) : Money.zero();
    if (!report.columns.amount) return null;
    return a.lines.reduce((s, l) => s.plus(Money.of(l.amount ?? 0)), Money.of(begin ?? 0));
  };

  const createAccount = (
    labelText: string,
    parent: GlAccount | undefined,
    implicit = false,
    nested = false,
  ): GlAccount => {
    const parsed = parseAccountLabel(labelText);
    const key = parent ? `${parent.key}:${normLabel(labelText)}` : normLabel(labelText);
    const existing = byKey.get(key);
    if (existing) return existing;
    const acct: GlAccount = {
      key,
      label: labelText,
      number: parsed.number,
      name: parsed.name,
      fullName: parent ? `${parent.fullName}:${parsed.name}` : parsed.name,
      parentKey: parent?.key,
      depth: parent ? parent.depth + 1 : 0,
      order: report.accounts.length,
      implicit: implicit || undefined,
      nested: nested || undefined,
      headerBalance: null,
      beginningRow: null,
      total: null,
      lines: [],
    };
    byKey.set(key, acct);
    report.accounts.push(acct);
    return acct;
  };

  const openAccount = (labelText: string, level: number, balance: string | null, rowNo: number) => {
    if (indentInformative) {
      while (stack.length && stack[stack.length - 1].level >= level) {
        const gone = stack.pop()!;
        if (!gone.acct.total) {
          report.warnings.push(`Account "${gone.acct.label}" has no Total row (closed at row ${rowNo}).`);
        }
      }
    }
    const open = stack.length ? stack[stack.length - 1].acct : undefined;
    let acct: GlAccount;
    const segs = labelText.split(':').map((s) => s.trim()).filter(Boolean);
    if (segs.length > 1) {
      // Full-path label ('Automobile:Fuel'): the path, not the stack, defines the parents.
      let parent: GlAccount | undefined;
      for (let i = 0; i < segs.length - 1; i++) parent = createAccount(segs[i], parent, true);
      acct = createAccount(segs[segs.length - 1], parent, false, !!parent && parent === open);
    } else {
      acct = createAccount(labelText, open, false, !!open);
    }
    if (balance !== null) acct.headerBalance = balance;
    if (acct.implicit) acct.implicit = undefined; // now has its own heading
    stack.push({ acct, level });
    lastLine = null;
  };

  const labelMatches = (acct: GlAccount, text: string): boolean => {
    const a = normLabel(acct.label);
    const b = normLabel(text);
    if (a === b) return true;
    const lastSeg = normLabel(text.split(':').pop() ?? text);
    if (a === lastSeg) return true;
    // PDF columns can truncate long labels.
    return b.length >= 8 && (a.startsWith(b) || b.startsWith(a));
  };

  for (let i = headerIdx + 1; i < rows.length; i++) {
    const row = rows[i];
    const rowNo = i + 1 - titleRows; // the sheet's own row number, for messages
    const cells = row.cells;
    const nonEmpty = cells.map((c) => (c ?? '').trim()).filter(Boolean);
    if (!nonEmpty.length) continue;
    if (isGlHeader(cells)) continue; // header repeated on each page
    const joined = nonEmpty.join(' ');
    if (nonEmpty.length === 1 && (FOOTER_TEXT.test(joined) || titleSet.has(joined.toLowerCase()))) continue;

    const label = labelOf(row);
    const commaCell = AMOUNT_COLUMNS.map((c) => get(cells, c)).find(isDecimalCommaAmount);
    if (commaCell) {
      report.errors.push(
        `Row ${rowNo}: "${commaCell}" is written with a decimal comma, so it can't be read reliably. Export the report from QuickBooks again (Excel .xlsx, or CSV without re-saving it in Excel).`,
      );
      continue;
    }
    let typeTxt = get(cells, 'type');
    const date = parseQbDate(get(cells, 'date'));
    const debit = parseAmount(get(cells, 'debit'));
    const credit = parseAmount(get(cells, 'credit'));
    const amount = parseAmount(get(cells, 'amount'));
    const balance = parseAmount(get(cells, 'balance'));
    const hasMoney = !!(debit || credit || amount);
    const top = stack.length ? stack[stack.length - 1].acct : undefined;

    // A dated row is a transaction, whatever its memo says: a journal entry with the memo
    // "Beginning Balance" is a common way to enter opening balances in QuickBooks. Only on an
    // undated row does that memo mark the account's beginning balance (Ironbooks' own ledger
    // export writes it there).
    // QuickBooks Online writes "Beginning Balance" in the Date column.
    const isBeginning =
      (!!label && BEGINNING.test(label.text)) ||
      BEGINNING.test(typeTxt) ||
      BEGINNING.test(get(cells, 'date')) ||
      (!date && BEGINNING.test(get(cells, 'memo')));

    // An amount cell that holds something we can't read used to count as blank: the row's amount
    // was lost and the rest of its transaction went to review for a "missing account". The cell
    // still reads as blank below (so the accounts around it keep their shape), but the report is
    // blocked, with the row and the text to look for. Only on the rows that are used: a
    // transaction, a heading or Total row, a Beginning Balance row. A stray note anywhere else
    // ("Unaudited" under Balance after the TOTAL row, a footer line of a PDF) is ignored with a
    // warning further down, as it always was.
    if (isBeginning || date || label) {
      const badCol = AMOUNT_COLUMNS.find((c) => isUnreadableAmount(get(cells, c)));
      if (badCol) {
        unreadableRows++;
        if (unreadableRows <= MAX_UNREADABLE_ROWS_LISTED) {
          const text = get(cells, badCol);
          report.errors.push(
            `Row ${rowNo}: "${text.length > 60 ? `${text.slice(0, 60)}…` : text}" in the ${header[col[badCol]!].trim()} column can't be read as an amount. Correct that cell, or export the report from QuickBooks again (Excel .xlsx, or CSV without re-saving it in Excel).`,
          );
        }
      }
    }

    if (isBeginning) {
      if (!top) {
        report.errors.push(`Row ${rowNo}: a Beginning Balance row appears before any account heading.`);
        continue;
      }
      const value = balance ?? amount ?? (debit || credit ? Money.of(debit).minus(Money.of(credit)) : null);
      top.beginningRow = amountStr(value) ?? '0.00';
      continue;
    }

    if (date) {
      if (!typeTxt && label) typeTxt = label.text; // centred PDF header: Type text left of it
      if (!top) {
        report.errors.push(`Row ${rowNo}: a transaction (${typeTxt} ${get(cells, 'date')}) appears before any account heading.`);
        continue;
      }
      const line: GlLine = {
        accountKey: top.key,
        row: rowNo,
        type: typeTxt,
        date,
        num: get(cells, 'num'),
        adj: /^(x|y|yes|true|✓|√|adj)$/i.test(get(cells, 'adj')),
        name: get(cells, 'name'),
        memo: get(cells, 'memo'),
        className: get(cells, 'class'),
        split: get(cells, 'split'),
        transId: get(cells, 'transId'),
        debit: toAmountString(debit ?? 0),
        credit: toAmountString(credit ?? 0),
        amount: report.columns.amount ? toAmountString(amount ?? 0) : null,
        balance: amountStr(balance),
      };
      if (debit?.isNegative() || credit?.isNegative()) {
        // A negative debit is a credit (and vice versa) — normalise rather than reject.
        const net = Money.of(debit).minus(Money.of(credit));
        line.debit = toAmountString(net.isPositive() ? net : 0);
        line.credit = toAmountString(net.isNegative() ? net.negated() : 0);
      }
      top.lines.push(line);
      lastLine = line;
      continue;
    }

    if (label && /^total\b/i.test(label.text)) {
      const rest = label.text.replace(/^total\s*/i, '').trim();
      const totals: GlTotals = {
        debit: amountStr(debit),
        credit: amountStr(credit),
        amount: amountStr(amount),
        balance: amountStr(balance),
      };
      lastLine = null;
      if (!rest) {
        report.grandTotal = totals;
        continue;
      }
      let idx = -1;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (labelMatches(stack[s].acct, rest)) {
          idx = s;
          break;
        }
      }
      // QuickBooks Online's "Total for X" / "Total for X with sub-accounts" (onlineLayout). Its
      // Total rows print no ending balance, so it is worked out here from the account's own rows
      // (closeOnline); read as a blank, every ending balance would have been zero.
      const online = idx < 0 && onlineLayout ? ONLINE_TOTAL.exec(rest) : null;
      if (online) {
        for (let s = stack.length - 1; s >= 0; s--) {
          if (labelMatches(stack[s].acct, online[1])) {
            idx = s;
            break;
          }
        }
      }
      if (online && idx >= 0) {
        const acct = stack[idx].acct;
        const withSubs = !!online[2];
        const kids = report.accounts.filter((x) => x.parentKey === acct.key);
        // A parent's own "Total for X" ahead of its "Total for X with sub-accounts": the second
        // one closes it (with its sub-accounts' balances); this one is only checked.
        const laterWithSubs =
          !withSubs &&
          (totalRowAfter(`Total for ${online[1]} with sub-accounts`, i) !== undefined ||
            totalRowAfter(`Total for ${online[1]} with subaccounts`, i) !== undefined);
        const ownEnd = onlineOwnEnding(acct);
        const ownSum = acct.lines.reduce((s, l) => s.plus(Money.of(l.amount ?? 0)), Money.zero());
        const kidsSum = withSubs ? kids.reduce((s, k) => s.plus(Money.of(k.total?.amount ?? 0)), Money.zero()) : Money.zero();
        // Its rows must add up to the amount on its Total row (a blank one is zero): a row that was
        // not read, or read under another account, shows here and blocks the report.
        if (report.columns.amount && !ownSum.plus(kidsSum).equals(Money.of(amount ?? 0))) {
          report.errors.push(
            `Row ${rowNo}: the rows of "${acct.label}"${withSubs ? ' and its sub-accounts' : ''} add up to ${toAmountString(ownSum.plus(kidsSum))}, but its Total row shows ${toAmountString(amount ?? 0)}. Some rows may be missing or misread.`,
          );
        }
        if (laterWithSubs) continue;
        for (let s = stack.length - 1; s > idx; s--) {
          if (!stack[s].acct.total) report.warnings.push(`Account "${stack[s].acct.label}" has no Total row.`);
        }
        // The ending balance as QuickBooks Desktop prints it on a parent's Total row: with its
        // sub-accounts' (each closed on its own Total row before). A parent closed without that
        // wording, or a report without a Balance column, gets its own only.
        // analyzeGl (computeEnd) takes a parent's printed balance as including its sub-accounts when
        // they were all opened inside its section (`nested`), and subtracts them again: so they are
        // included exactly then.
        // With Debit and Credit columns, the debits and credits on the Total row are kept, and
        // analyzeGl checks them against the rows (totalActivity) and decides from them whether the
        // row includes the sub-accounts; the balance then includes them exactly when the wording
        // says so.
        const printsActivity = report.columns.debitCredit && (debit !== null || credit !== null);
        const kidsIncluded = printsActivity ? withSubs : kids.length > 0 && kids.every((k) => k.nested);
        const kidsEnd = kidsIncluded
          ? kids.reduce((s, k) => (s === null || k.total?.balance == null ? null : s.plus(Money.of(k.total.balance))), Money.zero() as Decimal | null)
          : Money.zero();
        const ending = report.columns.balance && ownEnd !== null && kidsEnd !== null ? ownEnd.plus(kidsEnd) : null;
        // A balance printed on the Total row (QuickBooks Online leaves it blank) must be the one the
        // rows lead to.
        if (balance !== null && ending !== null && !balance.equals(ending)) {
          report.errors.push(
            `Row ${rowNo}: the Total row of "${acct.label}" shows a balance of ${toAmountString(balance)}, but its rows end at ${toAmountString(ending)}. Some rows may be missing or misread.`,
          );
        }
        acct.total = {
          debit: printsActivity ? amountStr(debit) : null,
          credit: printsActivity ? amountStr(credit) : null,
          amount: amountStr(ownSum.plus(kidsSum)),
          balance: amountStr(ending),
        };
        onlineTotalsRead++;
        stack.length = idx;
        continue;
      }
      if (online) {
        // "Total for X" with no X open: never a heading of its own in this layout.
        if (hasMoney) report.errors.push(`Row ${rowNo}: "Total ${rest}" does not match any open account heading.`);
        else report.warnings.push(`Row ${rowNo} ignored: "${label.text}" does not match any open account heading.`);
        continue;
      }
      if (idx < 0) {
        // "Total for Rent" where no account "for Rent" is open, but "Rent" is: QuickBooks Online's
        // wording. (QuickBooks Desktop's Total row of an account really named "for Rent" reads the
        // same, and was matched to its heading just above.)
        const onlineName = /^for\s+(\S.*)$/i.exec(rest)?.[1];
        if (!hasMoney) {
          // An account whose name merely starts with "Total" (QB Total rows always carry amounts).
          openAccount(label.text, label.level, amountStr(balance), rowNo);
        } else {
          if (onlineName && stack.some((s) => labelMatches(s.acct, onlineName))) onlineTotalRows++;
          report.errors.push(`Row ${rowNo}: "Total ${rest}" does not match any open account heading.`);
        }
        continue;
      }
      if (!hasMoney) {
        // A sub-account named "Total" plus its parent's name ("Wine" → "Total Wine") has a heading
        // that reads like its parent's Total row. It is the heading when its own Total row
        // ("Total Total Wine") comes before the next "Total Wine", which is then the parent's.
        const ownTotal = totalRowAfter(`Total ${label.text}`, i);
        const parentTotal = totalRowAfter(label.text, i);
        if (ownTotal !== undefined && parentTotal !== undefined && ownTotal < parentTotal) {
          openAccount(label.text, label.level, amountStr(balance), rowNo);
          continue;
        }
      }
      for (let s = stack.length - 1; s > idx; s--) {
        if (!stack[s].acct.total) {
          report.warnings.push(`Account "${stack[s].acct.label}" has no Total row.`);
        }
      }
      stack[idx].acct.total = totals;
      desktopTotalRows++;
      stack.length = idx;
      continue;
    }

    if (label) {
      openAccount(label.text, label.level, amountStr(balance), rowNo);
      continue;
    }

    // No label and no date: a wrapped memo/name line (PDF), a deep-indented heading, or junk.
    const textCols: ColName[] = ['type', 'num', 'name', 'memo', 'class', 'split'];
    const texts = textCols.filter((c) => get(cells, c));
    if (!hasMoney && balance === null && lastLine && texts.every((c) => ['name', 'memo', 'class', 'split'].includes(c))) {
      for (const c of texts) {
        const field = c === 'class' ? 'className' : c;
        const prev = (lastLine as unknown as Record<string, string>)[field];
        (lastLine as unknown as Record<string, string>)[field] = prev ? `${prev} ${get(cells, c)}` : get(cells, c);
      }
      continue;
    }
    if (!hasMoney && typeTxt && texts.length === 1) {
      openAccount(typeTxt, row.indent ?? (col.type ?? 0) * 1000, amountStr(balance), rowNo);
      continue;
    }
    if (hasMoney) {
      report.errors.push(`Row ${rowNo} has amounts but could not be read: "${joined}".`);
    } else {
      report.warnings.push(`Row ${rowNo} ignored: "${joined}".`);
    }
  }
  if (unreadableRows > MAX_UNREADABLE_ROWS_LISTED) {
    report.errors.push(`${unreadableRows - MAX_UNREADABLE_ROWS_LISTED} more row(s) hold amounts that can't be read.`);
  }
  // A report in which no account closes the QuickBooks Desktop way and Total rows read "Total for X"
  // is a QuickBooks Online one. Said once, and alone: it is why the file cannot be read, and
  // whatever else was found wrong in it (accounts that never close, balances that do not add up)
  // follows from that. A Desktop report with a stray "Total for X" row keeps its errors, row by row.
  // (A report in the QuickBooks Online layout is read: onlineLayout. This is for one whose
  // "Total for X" rows did not close their accounts.)
  if (!onlineLayout && onlineTotalRows && !desktopTotalRows) report.errors = [ONLINE_LEDGER_NOT_READ];
  if (onlineLayout && onlineTotalsRead) report.source = 'quickbooks-online';
  for (const s of stack) {
    if (!s.acct.total && !s.acct.implicit) report.warnings.push(`Account "${s.acct.label}" has no Total row.`);
  }
  if (!report.accounts.length) {
    report.errors.push('No accounts were found below the column headings.');
  }
  return report;
}

// ---------------------------------------------------------------------------
// Reference files: Account List / Trial Balance / IIF
// ---------------------------------------------------------------------------

export interface RefAccount {
  segments: Array<{ number?: string; name: string; label: string }>;
  qbType: QbAccountType | null;
  /** Trial Balance only: debit-positive balance. */
  balance: string | null;
}

export interface ReferenceData {
  kind: 'account-list' | 'trial-balance' | 'iif';
  asOf?: string;
  accounts: RefAccount[];
}

/** QB IIF chart of accounts (exact types via ACCNTTYPE; NAME is the 'Parent:Child' path). */
export function parseReferenceIif(text: string): ReferenceData {
  const parsed = parseIIF(text);
  const accounts: RefAccount[] = parsed.accounts.map((a) => {
    const segments = parseAccountPath(a.name);
    if (a.accnum && segments.length) segments[segments.length - 1].number = a.accnum.trim();
    return { segments, qbType: normalizeQbType(a.accntType), balance: null };
  });
  if (!accounts.length) {
    throw new ServiceError('VALIDATION', 'This IIF file has no chart of accounts (!ACCNT) section.');
  }
  return { kind: 'iif', accounts };
}

/**
 * QB Account Listing (Account + Type columns) or Trial Balance (Debit + Credit columns) grid.
 */
export function parseReferenceGrid(rows: GridRow[]): ReferenceData {
  const norm = (c: string) => c.trim().toLowerCase().replace(/\./g, '');
  const listIdx = rows.findIndex((r) => {
    const s = new Set(r.cells.map(norm));
    return s.has('account') && s.has('type');
  });
  if (listIdx >= 0) {
    const h = rows[listIdx].cells.map(norm);
    const accountCol = h.indexOf('account');
    const typeCol = h.indexOf('type');
    const numCol = h.findIndex((c) => ['accnt #', 'acct #', 'account #', 'number', 'acct no', 'account number'].includes(c));
    const accounts: RefAccount[] = [];
    for (const r of rows.slice(listIdx + 1)) {
      const name = (r.cells[accountCol] ?? '').trim();
      const qbType = normalizeQbType(r.cells[typeCol]);
      if (!name || !qbType) continue; // non-posting accounts, blank rows
      const segments = parseAccountPath(name);
      const num = numCol >= 0 ? (r.cells[numCol] ?? '').trim() : '';
      if (num && segments.length && !segments[segments.length - 1].number) {
        segments[segments.length - 1].number = num;
      }
      accounts.push({ segments, qbType, balance: null });
    }
    return { kind: 'account-list', accounts };
  }

  const tbIdx = rows.findIndex((r) => {
    const s = new Set(r.cells.map(norm));
    return s.has('debit') && s.has('credit') && !s.has('date');
  });
  if (tbIdx >= 0) {
    const h = rows[tbIdx].cells.map(norm);
    const dCol = h.indexOf('debit');
    const cCol = h.indexOf('credit');
    let asOf: string | undefined;
    for (const r of rows.slice(0, tbIdx)) {
      const p = parsePeriodLabel(r.cells.join(' '));
      if (p?.end) {
        asOf = p.end;
        break;
      }
    }
    const accounts: RefAccount[] = [];
    // Track indented sub-account hierarchy in Trial Balance exports (parent header rows with no
    // balance followed by indented sub-account rows and a "Total <Parent>" subtotal row).
    const tbStack: Array<{ level: number; label: string }> = [];
    for (const r of rows.slice(tbIdx + 1)) {
      let label = '';
      let firstCol = -1;
      for (let i = 0; i < Math.min(dCol, cCol); i++) {
        if ((r.cells[i] ?? '').trim()) {
          label = r.cells[i].trim();
          firstCol = i;
          break;
        }
      }
      if (!label || /^total$/i.test(label)) continue;
      // Skip "Total <Parent>" / "Total for <Parent>" subtotal rows and pop the hierarchy stack.
      const totalMatch = /^total\s+(?:for\s+)?(.+)$/i.exec(label);
      if (totalMatch) {
        const closed = totalMatch[1].trim().toLowerCase();
        const at = tbStack.map((s) => s.label.toLowerCase()).lastIndexOf(closed);
        if (at >= 0) {
          tbStack.length = at;
          continue;
        }
      }
      const d = parseAmount(r.cells[dCol]);
      const c = parseAmount(r.cells[cCol]);
      const rawCell = firstCol >= 0 ? r.cells[firstCol] ?? '' : '';
      const leadSpaces = rawCell.length - rawCell.trimStart().length;
      const level = r.indent ?? firstCol * 100 + leadSpaces;
      // Parent header row (no debit/credit amount): push onto hierarchy stack.
      if (!d && !c) {
        while (tbStack.length && tbStack[tbStack.length - 1].level >= level) tbStack.pop();
        tbStack.push({ level, label: label.replace(/:$/, '') });
        continue;
      }
      // Reconstruct full "Parent:Sub" path when indented under an open parent header.
      while (tbStack.length && tbStack[tbStack.length - 1].level >= level) tbStack.pop();
      const fullLabel = label.includes(':') || !tbStack.length
        ? label
        : [...tbStack.map((s) => s.label), label].join(':');
      accounts.push({
        segments: parseAccountPath(fullLabel),
        qbType: null,
        balance: toAmountString(Money.of(d).minus(Money.of(c))),
      });
    }
    return { kind: 'trial-balance', asOf, accounts };
  }
  throw new ServiceError(
    'VALIDATION',
    "This file doesn't look like a QuickBooks Account Listing (Account + Type columns) or Trial Balance (Debit + Credit columns).",
  );
}

/** Pick the first sheet that parses as a reference (Account List / Trial Balance). */
export function parseReferenceSheets(sheets: GridSheet[]): ReferenceData {
  let lastErr: unknown;
  for (const s of sheets) {
    try {
      return parseReferenceGrid(s.rows);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new ServiceError('VALIDATION', 'The reference file is empty.');
}

/** Pick the worksheet holding the GL (QB workbooks also carry a "QuickBooks Export Tips" sheet). */
export function parseGlSheets(sheets: GridSheet[]): GlReport {
  const sheet = sheets.find((s) => s.rows.some((r) => isGlHeader(r.cells)));
  if (!sheet) {
    // Re-run on the first sheet for the standard, friendly error.
    return parseGlGrid(sheets[0]?.rows ?? [], sheets[0]?.titleRows);
  }
  return parseGlGrid(sheet.rows, sheet.titleRows);
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

export type TypeSource = 'reference' | 'you' | 'parent' | 'guess';
export type Confidence = 'exact' | 'high' | 'medium' | 'low';

export interface GlAccountView {
  key: string;
  label: string;
  number?: string;
  name: string;
  fullName: string;
  parentKey?: string;
  depth: number;
  order: number;
  qbType: QbAccountType;
  typeSource: TypeSource;
  confidence: Confidence;
  typeReason: string;
  /** +1: printed balances are debit-positive for this account; -1: credit-positive. */
  sign: 1 | -1;
  signSource: 'running-balance' | 'account-type';
  /** Own (not rolled-up) balances, debit-positive. */
  beginning: string;
  ending: string;
  debits: string;
  credits: string;
  lineCount: number;
  /** As-of balance from the optional QB Trial Balance (debit-positive), when matched. */
  tbBalance: string | null;
}

export interface GlTxnLine {
  accountKey: string;
  debit: string;
  credit: string;
  memo: string;
  name: string;
  className: string;
}

export interface GlTxn {
  /** Stable journal sourceRef: 'qbgl:<hash>:<occurrence>'. */
  ref: string;
  /**
   * Only on an entry that 1.8.13 rebuilt differently (unnumbered entries of one day it put in one
   * entry): the sourceRefs 1.8.13 gave the entries that held this entry's lines. A company that
   * imported the report then has those in its books, so the import takes this entry for imported
   * when its own sourceRef or one of these is posted (isAlreadyImported in qbGlImport.ts).
   */
  legacyRefs?: string[];
  type: string;
  date: string;
  num: string;
  adj: boolean;
  name: string;
  memo: string;
  lines: GlTxnLine[];
}

export interface GlReviewLine {
  accountKey: string;
  accountName: string;
  row: number;
  debit: string;
  credit: string;
  name: string;
  memo: string;
  split: string;
}

export interface GlReviewItem {
  id: string;
  type: string;
  date: string;
  num: string;
  reason: string;
  /** Debits minus credits of the unmatched lines. */
  difference: string;
  lines: GlReviewLine[];
}

export type NameRole = 'customer' | 'vendor' | 'employee' | 'other';

export interface GlAnalysis {
  meta: {
    companyName?: string;
    title: string[];
    periodStart: string | null;
    periodEnd: string | null;
    periodLabel?: string;
    firstDate: string | null;
    lastDate: string | null;
    columns: GlReport['columns'];
    /** How printed balances are signed: per account type (QB default) or debit-positive. */
    convention: 'natural' | 'debit-positive';
  };
  accounts: GlAccountView[];
  transactions: GlTxn[];
  review: GlReviewItem[];
  names: Array<{ name: string; role: NameRole; count: number }>;
  classes: string[];
  totals: {
    lineDebits: string;
    lineCredits: string;
    beginningSum: string;
    endingSum: string;
    reportTotalDebit: string | null;
    reportTotalCredit: string | null;
  };
  stats: { lines: number; zeroLines: number; transactions: number; reviewItems: number; reviewLines: number };
  reference?: { kind: ReferenceData['kind']; asOf?: string; matched: number; unmatched: string[] };
  /** Trial Balance rows that match no GL account (label, debit-positive balance). */
  tbUnmatched: Array<{ label: string; balance: string }>;
  errors: string[];
  warnings: string[];
}

export interface AnalyzeOptions {
  reference?: ReferenceData | null;
  /** User choices from the mapping step: account key → QB type. */
  typeOverrides?: Record<string, QbAccountType>;
  periodStart?: string | null;
  periodEnd?: string | null;
}

// ---- type inference --------------------------------------------------------

const NAME_RULES: Array<[RegExp, QbAccountType, number]> = [
  [/accounts? receivable|\ba\/r\b/, 'Accounts Receivable', 8],
  [/accounts? payable|\ba\/p\b/, 'Accounts Payable', 8],
  [/undeposited funds/, 'Other Current Asset', 8],
  [/\b(checking|savings|money market|petty cash|cash on hand|bank)\b/, 'Bank', 5],
  [/^cash$|\bcash (account|in bank)\b/, 'Bank', 5],
  [/prepaid|employee advances?|inventory|loans? to|due from|notes? receivable|other receivable/, 'Other Current Asset', 5],
  [/accumulated depreciation|accum\.? depr|furniture|equipment|vehicles?|buildings?|\bland\b|leasehold|machinery|fixed assets?|computers?/, 'Fixed Asset', 5],
  [/security deposits?|goodwill|organi[sz]ation costs?|intangible|other assets?/, 'Other Asset', 5],
  [/credit card|\bvisa\b|mastercard|master card|\bamex\b|american express|discover card/, 'Credit Card', 6],
  [/payroll liabilit|sales tax payable|accrued|unearned|deferred revenue|customer deposits?|due to|line of credit|gift (card|certificate)|payable/, 'Other Current Liability', 6],
  [/notes? payable|\bloans?\b|mortgage|long[- ]term/, 'Long Term Liability', 5],
  [/equity|retained earnings|capital|owner|draws?\b|distributions?|common stock|shareholder|partner|dividends paid|opening bal/, 'Equity', 6],
  [/other income|interest income|interest earned|dividend income|gain on|finance charge income|miscellaneous income/, 'Other Income', 7],
  [/income|sales|revenue|fees earned|consulting|service/, 'Income', 4],
  [/cost of goods|\bcogs\b|cost of sales|purchases|materials|subcontract|job (costs?|expenses?)/, 'Cost of Goods Sold', 5],
  [/other expense|loss on|ask my accountant|penalt/, 'Other Expense', 5],
  [/expense|fees|\brent\b|utilities|insurance|supplies|repairs|advertising|payroll|wages|salar|depreciation|travel|meals|telephone|postage|dues|licenses|taxes|professional|automobile|office|uncategorized|charitable/, 'Expense', 4],
];

function numberRangeScores(num: string | undefined, add: (t: QbAccountType, s: number) => void) {
  if (!num) return;
  const digits = /^\d+/.exec(num)?.[0];
  if (!digits) return;
  const lead = Number(digits[0]);
  const five = digits.length >= 5;
  const n = Number(digits.slice(0, 5).padEnd(5, '0')); // normalise to 5 digits
  switch (lead) {
    case 1:
      for (const t of ['Bank', 'Accounts Receivable', 'Other Current Asset', 'Fixed Asset', 'Other Asset'] as const) add(t, 2);
      if (n < 11000) add('Bank', 1);
      else if (n < 12000) add('Accounts Receivable', 1);
      else if (n < 15000) add('Other Current Asset', 1);
      else if (n < 18000) add('Fixed Asset', 1);
      else add('Other Asset', 1);
      break;
    case 2:
      for (const t of ['Accounts Payable', 'Credit Card', 'Other Current Liability', 'Long Term Liability'] as const) add(t, 2);
      if (n < 21000) add('Accounts Payable', 1);
      else if (n < 22000) add('Credit Card', 1);
      else if (n < 27000) add('Other Current Liability', 1);
      else add('Long Term Liability', 1);
      break;
    case 3:
      add('Equity', 4);
      break;
    case 4:
      add('Income', 4);
      break;
    case 5:
      add('Cost of Goods Sold', 3);
      add('Expense', 1);
      break;
    case 6:
      add('Expense', 4);
      break;
    case 7:
      if (five) {
        add('Other Income', 3);
        add('Expense', 1);
      } else add('Expense', 4);
      break;
    case 8:
      if (five) add('Other Expense', 3);
      else add('Other Income', 2);
      add('Expense', 1);
      break;
    case 9:
      add('Other Expense', 3);
      break;
  }
}

/** Per-account evidence from transaction types (which side of which document it sits on). */
function txnSignals(lines: Array<{ type: string; split: string; dr: Decimal }>, add: (t: QbAccountType, s: number) => void) {
  const seen = new Set<string>();
  const once = (k: string, t: QbAccountType, s: number) => {
    if (seen.has(k)) return;
    seen.add(k);
    add(t, s);
  };
  for (const l of lines) {
    const t = l.type.toLowerCase().replace(/\s+/g, ' ').trim();
    const debitSide = l.dr.isPositive();
    const creditSide = l.dr.isNegative();
    const main = isSplitMarker(l.split);
    if ((t === 'invoice' || t === 'statement charge') && debitSide && main) once('inv', 'Accounts Receivable', 8);
    if (t === 'payment' && creditSide) once('pmt-cr', 'Accounts Receivable', 4);
    if (t === 'credit memo' && creditSide && main) once('cm', 'Accounts Receivable', 6);
    if (t === 'bill' && creditSide && main) once('bill', 'Accounts Payable', 8);
    if (t === 'item receipt' && creditSide && main) once('ir', 'Accounts Payable', 6);
    if (t.startsWith('bill pmt') && debitSide) once('billpmt-dr', 'Accounts Payable', 5);
    if (t === 'bill pmt -check' && creditSide) once('billpmt-cr', 'Bank', 6);
    if (t === 'bill pmt -ccard' && creditSide) once('billpmtcc-cr', 'Credit Card', 6);
    if ((t === 'check' || t === 'paycheck' || t === 'liability check') && creditSide && main) once('chk', 'Bank', 6);
    if (t === 'deposit' && debitSide && main) once('dep', 'Bank', 6);
    if (t === 'credit card charge' && creditSide && main) once('ccc', 'Credit Card', 8);
    if (t === 'credit card credit' && debitSide && main) once('cccr', 'Credit Card', 8);
    if (t === 'sales tax payment' && debitSide) once('stp', 'Other Current Liability', 5);
    if (t === 'liability check' && debitSide) once('lc', 'Other Current Liability', 4);
  }
}

// ---- reconstruction ------------------------------------------------------

interface RLine {
  id: number;
  src: GlLine;
  accountKey: string;
  splitKey: string | null;
  marker: boolean;
  dr: Decimal;
}

function sumDr(lines: RLine[]): Decimal {
  return lines.reduce((s, l) => s.plus(l.dr), Money.zero());
}

/** Unique subset of `cands` whose amounts sum to `target` (null when none or ambiguous). */
function uniqueSubset(cands: RLine[], target: Decimal): RLine[] | null {
  if (cands.length > 20) return null;
  const solutions: RLine[][] = [];
  const pick: RLine[] = [];
  const walk = (i: number, sum: Decimal) => {
    if (solutions.length > 1) return;
    if (i === cands.length) {
      if (pick.length && sum.equals(target)) solutions.push([...pick]);
      return;
    }
    pick.push(cands[i]);
    walk(i + 1, sum.plus(cands[i].dr));
    pick.pop();
    walk(i + 1, sum);
  };
  walk(0, Money.zero());
  return solutions.length === 1 ? solutions[0] : null;
}

/**
 * Limits of uniqueStars. Past any of them it gives no answer, and the lines stay the one entry
 * they were in 1.8.13. A step is one try of "this many lines of this kind to this main line".
 *
 *  - STEPS: the tries one search may take. The groups that can be settled in the tests take 7 to
 *    66; this is room for bigger ones. A group that cannot be settled costs at most this, a few
 *    thousandths of a second, so a report full of such days costs a bounded time per day.
 *  - CELLS: main lines times kinds of line. The search nests one call per cell, so this bounds
 *    how deep it goes (40 deposits of 5 lines each on one day used to overflow the stack).
 *  - WAYS_LOG2: the ways the lines can be dealt out at all, as a power of two. Beyond about 24
 *    different lines for two entries there is practically always more than one answer, and no
 *    search within STEPS could show there is only one. Such a group is not searched at all.
 *
 * Every limit is on one group of lines alone. There is none on the report as a whole: how a day's
 * entries are rebuilt must not depend on what else the report holds, or the same day could get
 * other entries, with other sourceRefs, when the report is run again for a longer period.
 */
export const MAX_STAR_SEARCH_STEPS = 5_000;
const MAX_STAR_SEARCH_CELLS = 400;
const MAX_STAR_SEARCH_WAYS_LOG2 = 24;

/** For tests: the searches uniqueStars ran on the report analyzeGl read last, and the steps they took together. */
export const lastStarSearch = { searches: 0, steps: 0 };

/**
 * Several '-SPLIT-' main lines in ONE account (`mains`) and the lines whose Split names that
 * account (`others`): give each main line the lines that offset it, when the amounts allow one
 * answer only. Lines that print the same (account, amount, name, memo, class) are interchangeable:
 * answers that differ only in which of them went where are the same answer. Null when there is no
 * answer, more than one, or the search is past one of its limits (see MAX_STAR_SEARCH_STEPS).
 * The answer depends on `mains` and `others` alone.
 *
 * Unlike uniqueSubset (one main line at a time), this looks at all main lines together, so it also
 * settles two main lines of the same amount and print, and groups of more than 20 lines.
 */
function uniqueStars(mains: RLine[], others: RLine[]): RLine[][] | null {
  const printed = (l: RLine) => JSON.stringify([l.accountKey, l.dr.toFixed(2), l.src.name, l.src.memo, l.src.className]);
  const kinds: Array<{ amount: Decimal; lines: RLine[] }> = [];
  const kindAt = new Map<string, number>();
  for (const l of others) {
    const k = printed(l);
    const at = kindAt.get(k);
    if (at === undefined) {
      kindAt.set(k, kinds.length);
      kinds.push({ amount: l.dr, lines: [l] });
    } else {
      kinds[at].lines.push(l);
    }
  }
  // Not searched at all: too deep, or more ways to deal the lines out than a search could rule out.
  if (mains.length * kinds.length > MAX_STAR_SEARCH_CELLS) return null;
  let waysLog2 = 0;
  for (const kind of kinds) {
    for (let j = 1; j <= kind.lines.length; j++) waysLog2 += Math.log2((mains.length - 1 + j) / j);
  }
  if (waysLog2 > MAX_STAR_SEARCH_WAYS_LOG2) return null;

  // The kinds are dealt out largest amount first: a large line fits few main lines, so a wrong
  // start is dropped early.
  const order = kinds.map((_, k) => k).sort((a, b) => kinds[b].amount.abs().comparedTo(kinds[a].amount.abs()) || a - b);
  // What the kinds from place `p` of that order on can still add to, or take from, a main line's entry.
  const up: Decimal[] = [];
  const down: Decimal[] = [];
  up[kinds.length] = Money.zero();
  down[kinds.length] = Money.zero();
  for (let p = kinds.length - 1; p >= 0; p--) {
    const all = kinds[order[p]].amount.times(kinds[order[p]].lines.length);
    up[p] = all.isPositive() ? up[p + 1].plus(all) : up[p + 1];
    down[p] = all.isNegative() ? down[p + 1].plus(all) : down[p + 1];
  }

  const mainPrint = mains.map(printed);
  /** need[i]: what main line i's entry still lacks. share[i][k]: lines of kind k given to main line i. */
  const need = mains.map((m) => m.dr.negated());
  const share = mains.map(() => kinds.map(() => 0));
  const search: { steps: number; stopped: boolean; shape: string | null; share: number[][] } = {
    steps: 0,
    stopped: false,
    shape: null,
    share: [],
  };

  /** All kinds are dealt out: an answer when every entry balances. */
  const answer = (): void => {
    if (!need.every((n) => n.isZero())) return;
    const shape = JSON.stringify(mains.map((_, i) => JSON.stringify([mainPrint[i], share[i]])).sort());
    if (search.shape === null) {
      search.shape = shape;
      search.share = share.map((s) => [...s]);
    } else if (search.shape !== shape) {
      search.stopped = true; // two different answers: the report does not say which
    }
  };
  /**
   * Hand the `left` lines of the kind at place `p` not yet given out to main lines `i` and after
   * (earlier main lines first), then go on to the next kind. Nests at most one call per main line
   * and kind, which MAX_STAR_SEARCH_CELLS bounds.
   */
  const deal = (p: number, i: number, left: number): void => {
    const k = order[p];
    const last = i === mains.length - 1;
    const had = need[i];
    for (let n = left; n >= (last ? left : 0) && !search.stopped; n--) {
      if (++search.steps > MAX_STAR_SEARCH_STEPS) {
        search.stopped = true;
        break;
      }
      // Main line i gets no more of this kind: the kinds after it must be able to make up the rest.
      const still = had.minus(kinds[k].amount.times(n));
      if (still.lessThan(down[p + 1]) || still.greaterThan(up[p + 1])) continue;
      share[i][k] = n;
      need[i] = still;
      if (!last) deal(p, i + 1, left - n);
      else if (p + 1 === kinds.length) answer();
      else deal(p + 1, 0, kinds[order[p + 1]].lines.length);
    }
    share[i][k] = 0;
    need[i] = had;
  };
  if (kinds.length) deal(0, 0, kinds[order[0]].lines.length);
  else answer();
  lastStarSearch.searches++;
  lastStarSearch.steps += Math.min(search.steps, MAX_STAR_SEARCH_STEPS);
  if (search.stopped || search.shape === null) return null;

  // Main lines that print the same are interchangeable too, and which of them the search gave
  // which lines depends on its order. So that the entries do not: among such main lines, the
  // earlier one gets the share with more of the first kind of line (then the second, and so on).
  const mine = [...search.share];
  const samePrint = new Map<string, number[]>();
  mainPrint.forEach((print, i) => samePrint.set(print, [...(samePrint.get(print) ?? []), i]));
  for (const them of samePrint.values()) {
    const shares = them
      .map((i) => search.share[i])
      .sort((a, b) => {
        const k = a.findIndex((n, at) => n !== b[at]);
        return k < 0 ? 0 : b[k] - a[k];
      });
    them.forEach((i, at) => (mine[i] = shares[at]));
  }
  const next = kinds.map(() => 0);
  return mains.map((m, i) => {
    const lines: RLine[] = [];
    kinds.forEach((kind, k) => {
      for (let n = 0; n < mine[i][k]; n++) lines.push(kind.lines[next[k]++]);
    });
    return [m, ...lines.sort((a, b) => a.id - b.id)];
  });
}

/** A star of solveGroup's step 2: `entry[0]` is the main line. `byName`: the payee name alone chose its lines. */
interface Star {
  entry: RLine[];
  byName: boolean;
}

/**
 * Unrelated entries with the same type, date and blank Num that solveGroup put in ONE entry (its
 * step 3), as the separate entries they are, when the report itself proves it. Null when it does
 * not: the entries of solveGroup then stand as they are.
 *
 * QuickBooks Desktop prints '-SPLIT-' on the main line of an entry of three or more lines, and the
 * main line's account in the Split cell of every other line of that entry. So the main lines in
 * account X and the lines whose Split names X belong together, and lines that gather around
 * different accounts are different entries. That is proof only when:
 *  - every line says where it belongs (a '-SPLIT-' main line, or a Split that names a known account);
 *  - the lines around each account balance on their own;
 *  - lines around an account with no main line are all in that account (entries of two lines
 *    inside one account, the only kind step 1 leaves behind).
 * Several main lines in the same account are several entries; they are told apart when the
 * amounts allow one answer only (uniqueStars), and stay one entry otherwise.
 *
 * Where step 2 gave a main line of that account its lines by payee name alone, that star is looked
 * at again with the rest: with three main lines of one name of which two offset each other, the
 * first took every line and left the two others to step 3. The one answer the amounts allow, when
 * there is one, replaces such a star too (`dropped`).
 *
 * Amounts never move between accounts: the same lines are only grouped differently, and every
 * group returned balances. `was`: the entries of solveGroup that held an entry's lines.
 */
function provenEntries(
  stars: Star[],
  rest: RLine[],
): { dropped: RLine[][]; entries: Array<{ lines: RLine[]; was: RLine[][] }> } | null {
  const around = new Map<string, { mains: RLine[]; others: RLine[]; all: RLine[] }>();
  for (const l of rest) {
    const hub = l.marker ? l.accountKey : l.splitKey;
    if (!hub) return null;
    const h = around.get(hub) ?? { mains: [], others: [], all: [] };
    (l.marker ? h.mains : h.others).push(l);
    h.all.push(l);
    around.set(hub, h);
  }
  const dropped: RLine[][] = [rest];
  const entries: Array<{ lines: RLine[]; was: RLine[][] }> = [];
  const inOrder = (a: RLine, b: RLine) => a.id - b.id;
  for (const [hub, h] of around) {
    if (!sumDr(h.all).isZero()) return null;
    const hubStars = stars.filter((s) => s.entry[0].accountKey === hub);
    if (!h.mains.length) {
      // With a star in this account, these lines could as well be more lines of that star.
      if (hubStars.length || h.others.some((l) => l.accountKey !== hub)) return null;
      entries.push({ lines: h.all, was: [rest] });
    } else if (h.mains.length === 1) {
      entries.push({ lines: [h.mains[0], ...h.others], was: [rest] });
    } else if (!hubStars.some((s) => s.byName)) {
      for (const lines of uniqueStars(h.mains, h.others) ?? [h.all]) entries.push({ lines, was: [rest] });
    } else {
      const told = uniqueStars(
        [...hubStars.map((s) => s.entry[0]), ...h.mains].sort(inOrder),
        [...hubStars.flatMap((s) => s.entry.slice(1)), ...h.others].sort(inOrder),
      );
      if (!told) {
        entries.push({ lines: h.all, was: [rest] });
        continue;
      }
      const kept = new Set<RLine[]>();
      for (const lines of told) {
        const asBefore = hubStars.find((s) => s.entry.length === lines.length && s.entry.every((l) => lines.includes(l)));
        if (asBefore) kept.add(asBefore.entry);
        else entries.push({ lines, was: [...hubStars.map((s) => s.entry), rest].filter((e) => e.some((l) => lines.includes(l))) });
      }
      for (const s of hubStars) if (!kept.has(s.entry)) dropped.push(s.entry);
    }
  }
  // One entry holding the lines of step 3 again: nothing was told apart.
  if (entries.length === 1 && dropped.length === 1) return null;
  return { dropped, entries };
}

/**
 * Split one candidate group (same type/date/num/adj, or same Trans #) into balanced entries:
 *  1. pairs  — line in A whose Split is B  ↔  line in B whose Split is A, equal and opposite;
 *  2. stars  — '-SPLIT-' main line in A + the lines whose Split is A that exactly offset it;
 *  3. rest   — whatever remains: one entry if it balances and no line's Split contradicts it,
 *              otherwise a review item.
 * These are the entries as 1.8.13 rebuilt them, and their sourceRefs are in people's books.
 * provenEntries tells the one entry of step 3 apart afterwards, from `steps`.
 */
function solveGroup(
  lines: RLine[],
  byTransId: boolean,
): {
  txns: RLine[][];
  leftover: RLine[];
  contradicts: boolean;
  /** Set when step 3 posted what remained as one entry (`rest`, the last of `txns`): that entry and the stars of step 2. */
  steps?: { stars: Star[]; rest: RLine[] };
} {
  const total = sumDr(lines);
  if (byTransId) {
    return total.isZero() ? { txns: [lines], leftover: [], contradicts: false } : { txns: [], leftover: lines, contradicts: false };
  }

  const used = new Set<number>();
  const txns: RLine[][] = [];
  const free = () => lines.filter((l) => !used.has(l.id));
  const score = (a: RLine, b: RLine) =>
    (a.src.name === b.src.name ? 2 : 0) + (a.src.memo === b.src.memo ? 1 : 0) + (a.src.className === b.src.className ? 0.5 : 0);

  // 1. pairs
  for (const x of lines) {
    if (used.has(x.id) || x.marker || !x.splitKey || x.splitKey === x.accountKey) continue;
    let best: RLine | null = null;
    for (const y of lines) {
      if (y === x || used.has(y.id) || y.marker) continue;
      if (y.accountKey !== x.splitKey || y.splitKey !== x.accountKey) continue;
      if (!y.dr.equals(x.dr.negated())) continue;
      if (!best || score(x, y) > score(x, best)) best = y;
    }
    if (best) {
      used.add(x.id);
      used.add(best.id);
      txns.push([x, best]);
    }
  }

  // 2. stars
  const stars: Star[] = [];
  for (const m of lines) {
    if (used.has(m.id) || !m.marker) continue;
    const cands = free().filter((y) => y !== m && !y.marker && y.splitKey === m.accountKey);
    if (!cands.length) continue;
    const target = m.dr.negated();
    const mainsHere = free().filter((y) => y.marker && y.accountKey === m.accountKey).length;
    let chosen: RLine[] | null = null;
    let byName = false;
    if (mainsHere === 1 && sumDr(cands).equals(target)) chosen = cands;
    if (!chosen) {
      const sameName = cands.filter((c) => c.src.name === m.src.name);
      if (sameName.length && sumDr(sameName).equals(target)) {
        chosen = sameName;
        byName = true;
      }
    }
    if (!chosen) chosen = uniqueSubset(cands, target);
    if (chosen) {
      used.add(m.id);
      for (const c of chosen) used.add(c.id);
      const entry = [m, ...chosen];
      stars.push({ entry, byName });
      txns.push(entry);
    }
  }

  // 3. rest — only posted when the Split column agrees with the grouping (see splitsConsistent).
  const rest = free();
  if (!rest.length) return { txns, leftover: [], contradicts: false };
  if (sumDr(rest).isZero()) {
    // Prefer one entry per payee when each payee's lines balance on their own.
    const byName = new Map<string, RLine[]>();
    for (const l of rest) byName.set(l.src.name, [...(byName.get(l.src.name) ?? []), l]);
    const perPayee = [...byName.values()];
    if (byName.size > 1 && perPayee.every((g) => sumDr(g).isZero() && splitsConsistent(g))) {
      txns.push(...perPayee);
      return { txns, leftover: [], contradicts: false };
    }
    if (splitsConsistent(rest)) {
      txns.push(rest);
      return { txns, leftover: [], contradicts: false, steps: { stars, rest } };
    }
    // Balanced, but the Split column says these lines belong to other transactions: never force it.
    return { txns, leftover: rest, contradicts: true };
  }
  return { txns, leftover: rest, contradicts: false };
}

/**
 * True when no line's Split contradicts putting `entry` together: every non-'-SPLIT-' line whose
 * Split names a known account must point at another line of the same entry. Lines with an empty
 * or unrecognised Split carry no evidence either way.
 */
function splitsConsistent(entry: RLine[]): boolean {
  return entry.every((l) => {
    if (l.marker || !l.splitKey) return true;
    return entry.some((o) => o !== l && o.accountKey === l.splitKey);
  });
}

function hashOf(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40);
}

const CUSTOMER_TYPES = new Set(['invoice', 'payment', 'credit memo', 'sales receipt', 'statement charge', 'refund', 'customer refund']);
const VENDOR_TYPES = new Set([
  'bill', 'bill pmt -check', 'bill pmt -ccard', 'check', 'credit card charge', 'credit card credit',
  'item receipt', 'credit', 'liability check', 'sales tax payment', 'vendor credit',
]);
const EMPLOYEE_TYPES = new Set(['paycheck', 'liability adjustment', 'ytd adjustment']);

function roleOfType(type: string): NameRole {
  const t = type.toLowerCase().replace(/\s+/g, ' ').trim();
  if (EMPLOYEE_TYPES.has(t)) return 'employee';
  if (CUSTOMER_TYPES.has(t)) return 'customer';
  if (VENDOR_TYPES.has(t)) return 'vendor';
  return 'other';
}

/** Run the full analysis. Pure and deterministic for the same inputs. */
export function analyzeGl(report: GlReport, opts: AnalyzeOptions = {}): GlAnalysis {
  const errors = [...report.errors];
  const warnings = [...report.warnings];
  const accounts = report.accounts;
  const byKey = new Map(accounts.map((a) => [a.key, a]));
  const childrenOf = new Map<string, GlAccount[]>();
  for (const a of accounts) {
    if (a.parentKey) childrenOf.set(a.parentKey, [...(childrenOf.get(a.parentKey) ?? []), a]);
  }
  const topOf = (a: GlAccount): GlAccount => {
    let cur = a;
    while (cur.parentKey && byKey.get(cur.parentKey)) cur = byKey.get(cur.parentKey)!;
    return cur;
  };
  const subtreeLines = (a: GlAccount): GlLine[] => [
    ...a.lines,
    ...(childrenOf.get(a.key) ?? []).flatMap(subtreeLines),
  ];

  // ---- split-column resolution index ----
  const index = new Map<string, string | null>(); // normalised text → account key (null = ambiguous)
  const addIndex = (k: string, key: string) => {
    if (!k) return;
    if (index.has(k) && index.get(k) !== key) index.set(k, null);
    else index.set(k, key);
  };
  const labelPath = (a: GlAccount): string =>
    a.parentKey && byKey.get(a.parentKey) ? `${labelPath(byKey.get(a.parentKey)!)}:${a.label}` : a.label;
  for (const a of accounts) {
    addIndex(normLabel(labelPath(a)), a.key);
    addIndex(normLabel(a.fullName), a.key);
    addIndex(normLabel(a.label), a.key);
    if (a.number) addIndex(`#${a.number.toLowerCase()}`, a.key);
    addIndex(normLabel(a.name), a.key);
  }
  const resolveSplit = (raw: string): string | null => {
    const s = raw.trim();
    if (!s || isSplitMarker(s)) return null;
    for (const k of [normLabel(s), normLabel(s.split(':').pop() ?? s)]) {
      const hit = index.get(k);
      if (hit) return hit;
    }
    const last = parseAccountLabel(s.split(':').pop() ?? s);
    if (last.number) {
      const hit = index.get(`#${last.number.toLowerCase()}`);
      if (hit) return hit;
    }
    const byName = index.get(normLabel(last.name));
    return byName ?? null;
  };

  // ---- reference matching ----
  const ref = opts.reference ?? null;
  const refType = new Map<string, QbAccountType>();
  const tbBalance = new Map<string, Decimal>();
  const tbUnmatched: Array<{ label: string; balance: string }> = [];
  let refMatched = 0;
  const refUnmatched: string[] = [];
  if (ref) {
    for (const r of ref.accounts) {
      const leaf = r.segments[r.segments.length - 1];
      if (!leaf) continue;
      let key: string | null = null;
      if (leaf.number) key = index.get(`#${leaf.number.toLowerCase()}`) ?? null;
      if (!key) key = index.get(normLabel(r.segments.map((s) => s.name).join(':'))) ?? null;
      if (!key) key = index.get(normLabel(r.segments.map((s) => s.label).join(':'))) ?? null;
      if (!key && r.segments.length === 1) key = index.get(normLabel(leaf.name)) ?? null;
      const label = r.segments.map((s) => s.label).join(':');
      if (!key) {
        if (r.balance !== null && !Money.isZero(r.balance)) tbUnmatched.push({ label, balance: r.balance });
        else if (ref.kind !== 'trial-balance') refUnmatched.push(label);
        continue;
      }
      refMatched++;
      if (r.qbType) refType.set(key, r.qbType);
      if (r.balance !== null) tbBalance.set(key, Money.of(r.balance).plus(tbBalance.get(key) ?? 0));
    }
  }

  // ---- running-balance sign votes (Debit/Credit variant) ----
  const votes = new Map<string, { plus: number; minus: number; mismatch: number }>();
  for (const a of accounts) {
    const v = { plus: 0, minus: 0, mismatch: 0 };
    const hasChildren = (childrenOf.get(a.key) ?? []).length > 0;
    let prev: Decimal | null =
      !hasChildren && (a.beginningRow ?? a.headerBalance) !== null
        ? Money.of(a.beginningRow ?? a.headerBalance)
        : null;
    if (report.columns.debitCredit) {
      for (const l of a.lines) {
        const net = Money.of(l.debit).minus(l.credit);
        if (l.balance === null) continue;
        const bal = Money.of(l.balance);
        if (prev !== null && !net.isZero()) {
          const delta = bal.minus(prev);
          if (delta.equals(net)) v.plus++;
          else if (delta.equals(net.negated())) v.minus++;
          else v.mismatch++;
        }
        prev = bal;
      }
    }
    votes.set(a.key, v);
  }
  const anyMinus = [...votes.values()].some((v) => v.minus > v.plus);

  // ---- type inference ----
  const overrides = opts.typeOverrides ?? {};
  const guess = new Map<string, { t: QbAccountType; score: number; margin: number; reason: string }>();
  const scoreTop = (a: GlAccount, sideVote: number, withSignals: (add: (t: QbAccountType, s: number) => void) => void) => {
    const scores = new Map<QbAccountType, number>(QB_ACCOUNT_TYPES.map((t) => [t, 0]));
    const reasons: string[] = [];
    const add = (t: QbAccountType, s: number) => scores.set(t, (scores.get(t) ?? 0) + s);
    const nm = a.name.toLowerCase();
    for (const [re, t, s] of NAME_RULES) {
      if (re.test(nm)) {
        add(t, s);
        reasons.push(`name suggests ${t}`);
        break; // first (most specific) rule wins
      }
    }
    numberRangeScores(a.number, add);
    withSignals(add);
    if (sideVote !== 0) {
      for (const t of QB_ACCOUNT_TYPES) {
        if (isDebitNormal(t) !== sideVote > 0) add(t, -10);
      }
    }
    const ranked = [...scores.entries()].sort((x, y) => y[1] - x[1]);
    return { ranked, reasons };
  };

  const tops = accounts.filter((a) => !a.parentKey || !byKey.get(a.parentKey));
  const decide = (signalLines: (a: GlAccount) => Array<{ type: string; split: string; dr: Decimal }>) => {
    guess.clear();
    // Pass 1: names, numbers, transaction types, balance sign.
    const first = new Map<string, ReturnType<typeof scoreTop>>();
    for (const a of tops) {
      const sub = [a, ...accounts.filter((x) => x !== a && topOf(x) === a)];
      let side = 0;
      for (const s of sub) {
        const v = votes.get(s.key)!;
        if (v.plus > v.minus) side += 1;
        if (v.minus > v.plus) side -= 1;
      }
      // Only a natural-sign report reveals the normal side through its running balances.
      const sideVote = anyMinus ? side : 0;
      first.set(a.key, scoreTop(a, sideVote, (add) => txnSignals(subtreeLines(a).length ? sub.flatMap(signalLines) : [], add)));
    }
    // Pass 2: QB lists accounts in type order — nudge weak guesses toward their neighbours.
    const rankOf = (t: QbAccountType) => QB_ACCOUNT_TYPES.indexOf(t);
    const confident = tops.map((a) => {
      const r = first.get(a.key)!.ranked;
      return r[0][1] >= 6 && r[0][1] - r[1][1] >= 3 ? rankOf(r[0][0]) : null;
    });
    tops.forEach((a, i) => {
      const { ranked, reasons } = first.get(a.key)!;
      let lo = 0;
      let hi = QB_ACCOUNT_TYPES.length - 1;
      for (let j = i - 1; j >= 0; j--) if (confident[j] !== null) { lo = confident[j]!; break; }
      for (let j = i + 1; j < tops.length; j++) if (confident[j] !== null) { hi = confident[j]!; break; }
      const adjusted = ranked
        .map(([t, s]) => [t, s + (lo <= hi && rankOf(t) >= lo && rankOf(t) <= hi ? 2 : 0) + (lo === hi && rankOf(t) === lo ? 2 : 0)] as const)
        .sort((x, y) => y[1] - x[1]);
      const [best, second] = adjusted;
      guess.set(a.key, {
        t: best[0],
        score: best[1],
        margin: best[1] - second[1],
        reason: reasons[0] ?? (a.number ? `account number ${a.number}` : 'position in the report'),
      });
    });
  };

  // Line debit-positive amounts depend on the report variant (and, for 'Amount', a hypothesis).
  let amountHypothesis: 'debit-positive' | 'natural' = 'debit-positive';
  const typeOf = new Map<string, { t: QbAccountType; source: TypeSource; confidence: Confidence; reason: string }>();
  const resolveTypes = () => {
    typeOf.clear();
    const visit = (a: GlAccount, parentType?: QbAccountType) => {
      let entry: { t: QbAccountType; source: TypeSource; confidence: Confidence; reason: string };
      if (overrides[a.key] && QB_ACCOUNT_TYPES.includes(overrides[a.key])) {
        entry = { t: overrides[a.key], source: 'you', confidence: 'exact', reason: 'chosen by you' };
      } else if (refType.has(a.key)) {
        entry = { t: refType.get(a.key)!, source: 'reference', confidence: 'exact', reason: 'from your QuickBooks account list' };
      } else if (parentType) {
        entry = { t: parentType, source: 'parent', confidence: 'high', reason: 'same type as its parent account' };
      } else {
        const g = guess.get(a.key)!;
        entry = {
          t: g.t,
          source: 'guess',
          confidence: g.score >= 8 && g.margin >= 3 ? 'high' : g.score >= 4 && g.margin >= 1 ? 'medium' : 'low',
          reason: g.reason,
        };
      }
      typeOf.set(a.key, entry);
      for (const c of childrenOf.get(a.key) ?? []) visit(c, entry.t);
    };
    for (const a of tops) visit(a);
  };

  const lineDr = (l: GlLine): Decimal => {
    if (!report.columns.amount) return Money.of(l.debit).minus(l.credit);
    const amt = Money.of(l.amount);
    if (amountHypothesis === 'debit-positive') return amt;
    const t = typeOf.get(l.accountKey)?.t ?? 'Expense';
    return isDebitNormal(t) ? amt : amt.negated();
  };

  // Initial pass without signals for the 'Amount' variant (sides unknown until a hypothesis).
  decide(report.columns.amount ? () => [] : (a) => a.lines.map((l) => ({ type: l.type, split: l.split, dr: lineDr(l) })));
  resolveTypes();
  if (report.columns.amount) {
    // Choose the reading of the Amount column under which more document groups balance.
    const balancedGroups = () => {
      const sums = new Map<string, Decimal>();
      for (const a of accounts) {
        for (const l of a.lines) {
          const k = l.transId || `${l.type}|${l.date}|${l.num}|${l.adj}`;
          sums.set(k, (sums.get(k) ?? Money.zero()).plus(lineDr(l)));
        }
      }
      return [...sums.values()].filter((s) => s.isZero()).length;
    };
    amountHypothesis = 'debit-positive';
    const dp = balancedGroups();
    amountHypothesis = 'natural';
    const nat = balancedGroups();
    amountHypothesis = nat > dp ? 'natural' : 'debit-positive';
    decide((a) => a.lines.map((l) => ({ type: l.type, split: l.split, dr: lineDr(l) })));
    resolveTypes();
  }

  const convention: 'natural' | 'debit-positive' = report.columns.amount
    ? amountHypothesis
    : anyMinus
      ? 'natural'
      : (() => {
          // No account printed a credit-positive running balance. If some credit-normal account
          // has activity whose running balance rises with debits, the report is debit-positive.
          for (const a of accounts) {
            const v = votes.get(a.key)!;
            const t = typeOf.get(a.key)!.t;
            if (!isDebitNormal(t) && v.plus > 0) return 'debit-positive';
          }
          return 'natural';
        })();

  // ---- balances ----
  const signOf = new Map<string, { s: 1 | -1; src: GlAccountView['signSource'] }>();
  for (const a of accounts) {
    const v = votes.get(a.key)!;
    const t = typeOf.get(a.key)!.t;
    if (!report.columns.amount && v.plus !== v.minus) {
      signOf.set(a.key, { s: v.plus > v.minus ? 1 : -1, src: 'running-balance' });
    } else {
      signOf.set(a.key, { s: convention === 'natural' && !isDebitNormal(t) ? -1 : 1, src: 'account-type' });
    }
    if (v.mismatch > 0 && !report.columns.amount) {
      warnings.push(`"${a.fullName}": the running balance doesn't follow the amounts on ${v.mismatch} row(s). The totals are still checked below.`);
    }
  }

  const own = new Map<string, { dr: Decimal; cr: Decimal; net: Decimal }>();
  for (const a of accounts) {
    let dr = Money.zero();
    let cr = Money.zero();
    for (const l of a.lines) {
      const x = lineDr(l);
      if (x.isPositive()) dr = dr.plus(x);
      else cr = cr.minus(x);
    }
    own.set(a.key, { dr, cr, net: dr.minus(cr) });
  }
  const subtreeActivity = (a: GlAccount): { dr: Decimal; cr: Decimal } => {
    const o = own.get(a.key)!;
    let dr = o.dr;
    let cr = o.cr;
    for (const c of childrenOf.get(a.key) ?? []) {
      const s = subtreeActivity(c);
      dr = dr.plus(s.dr);
      cr = cr.plus(s.cr);
    }
    return { dr, cr };
  };

  const subtreeNet = (a: GlAccount): Decimal =>
    (childrenOf.get(a.key) ?? []).reduce((acc, c) => acc.plus(subtreeNet(c)), own.get(a.key)!.net);

  /**
   * The debits and credits printed on an account's Total row, or null when it prints neither. A
   * blank on one side only is a zero (the cell is left empty when nothing moved on that side);
   * with both blank the row shows no activity to check the rows against.
   */
  const totalActivity = (a: GlAccount): { td: Decimal; tc: Decimal } | null =>
    a.total && (a.total.debit !== null || a.total.credit !== null)
      ? { td: Money.of(a.total.debit ?? 0), tc: Money.of(a.total.credit ?? 0) }
      : null;

  const endCache = new Map<string, Decimal>(); // subtree ending (debit-positive)
  const ownEnd = new Map<string, Decimal>();
  const ownBegin = new Map<string, Decimal>();
  if (!report.columns.balance) {
    warnings.push(
      "This report has no Balance column, so it shows no beginning balances — only the period's activity will be imported. Add the Balance column in QuickBooks (Customize Report) to bring balances over.",
    );
  }
  const computeEnd = (a: GlAccount): Decimal => {
    if (endCache.has(a.key)) return endCache.get(a.key)!;
    const s = signOf.get(a.key)!.s;
    const kids = childrenOf.get(a.key) ?? [];
    const kidsEnd = kids.reduce((acc, c) => acc.plus(computeEnd(c)), Money.zero());
    const o = own.get(a.key)!;
    const explicitBegin = a.beginningRow ?? a.headerBalance;
    // Does the parent's Total row include its sub-accounts? QB Desktop's nested layout does;
    // a flat 'Parent:Child' layout does not. Prefer what the Total row's activity says.
    let rollup = kids.length > 0 && kids.every((k) => k.nested);
    const printed = totalActivity(a);
    if (printed && kids.length) {
      const sub = subtreeActivity(a);
      const { td, tc } = printed;
      const matchesOwn = td.equals(o.dr) && tc.equals(o.cr);
      const matchesSub = td.equals(sub.dr) && tc.equals(sub.cr);
      if (matchesOwn !== matchesSub) rollup = matchesSub;
    }
    let mine: Decimal;
    if (a.total && report.columns.balance) {
      // A blank balance on a Total row is a zero balance.
      const shown = Money.of(a.total.balance ?? 0).times(s);
      mine = rollup ? shown.minus(kidsEnd) : shown;
    } else if (a.total) {
      // No Balance column: the Total row is the period activity; there is no beginning balance.
      mine = (explicitBegin !== null ? Money.of(explicitBegin).times(s) : Money.zero()).plus(o.net);
    } else {
      const lastBal = [...a.lines].reverse().find((l) => l.balance !== null)?.balance ?? null;
      if (lastBal !== null && !kids.length) mine = Money.of(lastBal).times(s);
      else if (explicitBegin !== null && !kids.length) mine = Money.of(explicitBegin).times(s).plus(o.net);
      else mine = o.net;
      if (!a.implicit && (a.lines.length || explicitBegin !== null)) {
        warnings.push(`"${a.fullName}" has no Total row; its ending balance was worked out from its rows.`);
      }
    }
    ownEnd.set(a.key, mine);
    ownBegin.set(a.key, mine.minus(o.net));
    const full = mine.plus(kidsEnd);
    endCache.set(a.key, full);
    return full;
  };
  for (const a of tops) computeEnd(a);

  // Self-checks: each account must roll forward from its beginning balance to its Total row,
  // and its rows must add up to the activity printed on the Total row.
  for (const a of accounts) {
    const s = signOf.get(a.key)!.s;
    const kids = childrenOf.get(a.key) ?? [];
    const explicitBegin = a.beginningRow ?? a.headerBalance;
    if (explicitBegin !== null && a.total && report.columns.balance) {
      const shown = Money.of(explicitBegin).times(s);
      const mine = ownBegin.get(a.key)!;
      const subtreeBegin = endCache.get(a.key)!.minus(subtreeNet(a));
      if (!shown.equals(mine) && !(kids.length && shown.equals(subtreeBegin))) {
        errors.push(
          `"${a.fullName}": the beginning balance (${toAmountString(shown)}) plus this period's activity does not equal the ending balance on its Total row (that needs a beginning balance of ${toAmountString(mine)}). Some rows may be missing from the export.`,
        );
      }
    }
    const printed = totalActivity(a);
    if (printed && report.columns.debitCredit) {
      const o = own.get(a.key)!;
      const sub = subtreeActivity(a);
      const { td, tc } = printed;
      const okOwn = td.equals(o.dr) && tc.equals(o.cr);
      const okSub = td.equals(sub.dr) && tc.equals(sub.cr);
      if (!okOwn && !okSub) {
        errors.push(
          `"${a.fullName}": its rows add up to debits ${toAmountString(sub.dr)} / credits ${toAmountString(sub.cr)}, but the Total row shows ${toAmountString(td)} / ${toAmountString(tc)}. Some rows may be missing or misread.`,
        );
      }
    }
  }

  let beginningSum = Money.zero();
  let endingSum = Money.zero();
  let lineDebits = Money.zero();
  let lineCredits = Money.zero();
  for (const a of accounts) {
    beginningSum = beginningSum.plus(ownBegin.get(a.key)!);
    endingSum = endingSum.plus(ownEnd.get(a.key)!);
    lineDebits = lineDebits.plus(own.get(a.key)!.dr);
    lineCredits = lineCredits.plus(own.get(a.key)!.cr);
  }
  const guessedSign = accounts
    .filter((a) => signOf.get(a.key)!.src === 'account-type' && !ownEnd.get(a.key)!.isZero() && typeOf.get(a.key)!.confidence !== 'exact')
    .map((a) => a.fullName);
  const signHint = guessedSign.length
    ? ` Check the account types of: ${guessedSign.slice(0, 8).join(', ')}${guessedSign.length > 8 ? ', …' : ''} — their balance direction was worked out from the type.`
    : '';
  if (!beginningSum.isZero()) {
    errors.push(
      `The beginning balances in this report don't add up to zero (they are off by ${toAmountString(beginningSum)}). A complete General Ledger always nets to zero, so the opening entry can't be balanced. Export the GL for ALL accounts (no filters).${signHint}`,
    );
  }
  // An out-of-balance ending total (or report TOTAL row) is explained when it equals the
  // transactions that could not be matched (e.g. a report filtered to some accounts): those go
  // to review and the import can still proceed with the user's explicit variance acceptance.
  // Otherwise it means we misread the report, which blocks the import.
  const deferred: Array<{ amount: Decimal; message: string }> = [];
  if (!endingSum.isZero()) {
    deferred.push({
      amount: endingSum,
      message: `The ending balances in this report don't add up to zero (they are off by ${toAmountString(endingSum)}). Export the GL for ALL accounts (no filters).${signHint}`,
    });
  }
  if (report.grandTotal && report.columns.debitCredit) {
    const gd = report.grandTotal.debit !== null ? Money.of(report.grandTotal.debit) : null;
    const gc = report.grandTotal.credit !== null ? Money.of(report.grandTotal.credit) : null;
    if (gd && gc && !gd.equals(gc)) {
      deferred.push({
        amount: gd.minus(gc),
        message: `The report's own TOTAL row is out of balance (debits ${toAmountString(gd)} ≠ credits ${toAmountString(gc)}).`,
      });
    }
    if (gd && !gd.equals(lineDebits)) {
      errors.push(`The report's TOTAL debits are ${toAmountString(gd)} but the rows we read add up to ${toAmountString(lineDebits)}. Some rows were not read.`);
    }
    if (gc && !gc.equals(lineCredits)) {
      errors.push(`The report's TOTAL credits are ${toAmountString(gc)} but the rows we read add up to ${toAmountString(lineCredits)}. Some rows were not read.`);
    }
  }

  // ---- period ----
  const allLines = accounts.flatMap((a) => a.lines);
  const dates = allLines.map((l) => l.date).sort();
  const firstDate = dates[0] ?? null;
  const lastDate = dates[dates.length - 1] ?? null;
  const periodStart = opts.periodStart || report.period.start || firstDate;
  const periodEnd = opts.periodEnd || report.period.end || lastDate;
  if (periodStart && firstDate && firstDate < periodStart) {
    errors.push(`Some transactions (from ${firstDate}) are dated before the period start ${periodStart}. Check the report dates.`);
  }
  if (periodEnd && lastDate && lastDate > periodEnd) {
    errors.push(`Some transactions (to ${lastDate}) are dated after the period end ${periodEnd}. Check the report dates.`);
  }
  if (!periodStart && !beginningSum.isZero()) {
    errors.push('The report period start date is unknown; enter it so the opening balances can be dated.');
  }

  // ---- reconstruction ----
  let nextId = 0;
  const groups = new Map<string, { byTransId: boolean; lines: RLine[] }>();
  let zeroLines = 0;
  for (const a of accounts) {
    for (const l of a.lines) {
      const dr = lineDr(l);
      if (dr.isZero()) {
        zeroLines++;
        continue;
      }
      const byTransId = !!l.transId;
      const gk = byTransId ? `#${l.transId}` : `${l.type.toLowerCase()}|${l.date}|${l.num}|${l.adj}`;
      const g = groups.get(gk) ?? { byTransId, lines: [] };
      g.lines.push({
        id: nextId++,
        src: l,
        accountKey: a.key,
        splitKey: resolveSplit(l.split),
        marker: isSplitMarker(l.split),
        dr,
      });
      groups.set(gk, g);
    }
  }
  const transactions: GlTxn[] = [];
  const review: GlReviewItem[] = [];
  const occurrences = new Map<string, number>();
  const nameRoles = new Map<string, { customer: number; vendor: number; employee: number; other: number }>();
  const vote = (name: string, role: NameRole) => {
    if (!name) return;
    const v = nameRoles.get(name) ?? { customer: 0, vendor: 0, employee: 0, other: 0 };
    v[role]++;
    nameRoles.set(name, v);
  };
  // QB's own rule: the Name on an Accounts Receivable line is always a customer, on an Accounts
  // Payable line always a vendor — whatever the transaction type (a General Journal opening
  // balance per customer, a refund Check to a customer). That decides the name's list outright.
  const controlNames = new Map<string, { ar: boolean; ap: boolean }>();
  const markControl = (name: string, side: 'ar' | 'ap') => {
    if (!name) return;
    const c = controlNames.get(name) ?? { ar: false, ap: false };
    c[side] = true;
    controlNames.set(name, c);
  };
  const classes = new Set<string>();
  for (const l of allLines) if (l.className) classes.add(l.className);

  /** One rebuilt entry as it is posted: its header (from the main line) and its lines. */
  const entryOf = (t: RLine[]) => {
    const main = t.find((l) => l.marker) ?? t[0];
    const src = main.src;
    const header = {
      type: src.type,
      date: src.date,
      num: src.num,
      adj: src.adj,
      name: src.name || t.find((l) => l.src.name)?.src.name || '',
      memo: src.memo || t.find((l) => l.src.memo)?.src.memo || '',
    };
    const lines: GlTxnLine[] = t.map((l) => ({
      accountKey: l.accountKey,
      debit: toAmountString(l.dr.isPositive() ? l.dr : 0),
      credit: toAmountString(l.dr.isNegative() ? l.dr.negated() : 0),
      memo: l.src.memo,
      name: l.src.name,
      className: l.src.className,
    }));
    return { header, lines };
  };
  /** The next unused sourceRef for an entry: its fingerprint plus how often that was seen before. */
  const nextRef = (e: ReturnType<typeof entryOf>): string => {
    const fingerprint = hashOf([
      e.header.type.toLowerCase(),
      e.header.date,
      e.header.num,
      e.header.adj,
      e.lines
        .map((l) => [byKey.get(l.accountKey)!.fullName.toLowerCase(), l.debit, l.credit, l.name, l.memo, l.className])
        .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1)),
    ]);
    const occ = occurrences.get(fingerprint) ?? 0;
    occurrences.set(fingerprint, occ + 1);
    return `qbgl:${fingerprint}:${occ}`;
  };

  // First every entry of the whole report as 1.8.13 rebuilt it, with the sourceRef it gave it, in
  // its order. A company that imported this report before holds its entries under these.
  const rebuilt = [...groups].map(([gk, g]) => {
    const solved = solveGroup(g.lines, g.byTransId);
    const asBefore = new Map(solved.txns.map((t) => [t, { entry: entryOf(t), ref: '' }]));
    for (const b of asBefore.values()) b.ref = nextRef(b.entry);
    return { gk, solved, asBefore };
  });
  lastStarSearch.searches = 0;
  lastStarSearch.steps = 0;

  for (const { gk, solved, asBefore } of rebuilt) {
    const { leftover, contradicts } = solved;
    // What the report proves about this group, from this group alone.
    const told = solved.steps ? provenEntries(solved.steps.stars, solved.steps.rest) : null;
    // Entries the report proves to be apart replace the ones that held their lines. Each gets a
    // sourceRef of its own (numbered after every 1.8.13 one of the report, so it is never one of
    // them) and carries the sourceRefs of the entries it replaces as `legacyRefs`: the import
    // takes an entry for imported when either is in the books, so a report imported before posts
    // nothing twice.
    const replaces = new Map(told?.entries.map((e) => [e.lines, e.was]));
    const txns = told ? [...solved.txns.filter((t) => !told.dropped.includes(t)), ...replaces.keys()] : solved.txns;
    for (const t of txns) {
      // Invariant: every rebuilt entry balances exactly (re-checked by postJournalEntry).
      if (!sumDr(t).isZero()) throw new ServiceError('INTERNAL', `Rebuilt entry ${gk} does not balance.`);
      const entry = asBefore.get(t)?.entry ?? entryOf(t);
      const { header, lines } = entry;
      const ref = asBefore.get(t)?.ref ?? nextRef(entry);
      const was = replaces.get(t);
      transactions.push({
        ref,
        ...header,
        lines,
        ...(was ? { legacyRefs: [...new Set(was.map((b) => asBefore.get(b)!.ref))] } : {}),
      });
      const role = roleOfType(header.type);
      vote(header.name, role);
      for (const l of lines) {
        if (l.name && l.name !== header.name && l.name.includes(':')) vote(l.name, 'customer'); // jobs
        const qbType = typeOf.get(l.accountKey)?.t;
        const side = qbType === 'Accounts Receivable' ? 'ar' : qbType === 'Accounts Payable' ? 'ap' : null;
        if (side) {
          const n = l.name || header.name;
          if (n && !nameRoles.has(n)) vote(n, side === 'ar' ? 'customer' : 'vendor');
          markControl(n, side);
        }
      }
    }
    if (leftover.length) {
      const first = leftover[0].src;
      const diff = sumDr(leftover);
      const pairedElsewhere = txns.length > 0;
      review.push({
        id: hashOf([gk, leftover.map((l) => l.src.row)]).slice(0, 12),
        type: first.type,
        date: first.date,
        num: first.num,
        difference: toAmountString(diff),
        reason: contradicts
          ? `These lines offset each other, but their Split column says each one belongs with a different account, so they may be separate ${first.type || 'transaction'}s whose other halves are missing. Please check them in QuickBooks.`
          : pairedElsewhere
          ? `These lines are left over after matching the rest of this ${first.type || 'transaction'} group, and they don't balance (off by ${toAmountString(diff.abs())}).`
          : `The lines of this ${first.type || 'transaction'} don't balance (off by ${toAmountString(diff.abs())}). The other side may be in an account missing from the export.`,
        lines: leftover.map((l) => ({
          accountKey: l.accountKey,
          accountName: byKey.get(l.accountKey)!.fullName,
          row: l.src.row,
          debit: toAmountString(l.dr.isPositive() ? l.dr : 0),
          credit: toAmountString(l.dr.isNegative() ? l.dr.negated() : 0),
          name: l.src.name,
          memo: l.src.memo,
          split: l.src.split,
        })),
      });
    }
  }
  transactions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const reviewNet = review.reduce((acc, r) => acc.plus(r.difference), Money.zero());
  for (const d of deferred) {
    if (review.length && d.amount.equals(reviewNet)) {
      warnings.push(`${d.message} This is exactly the amount of the transactions listed for review.`);
    } else {
      errors.push(d.message);
    }
  }
  review.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const names = [...nameRoles.entries()]
    .map(([name, v]) => {
      const order: NameRole[] = ['employee', 'customer', 'vendor'];
      let role: NameRole = 'other';
      let best = 0;
      for (const r of order) {
        if (v[r] > best) {
          best = v[r];
          role = r;
        }
      }
      const ctl = controlNames.get(name);
      if (ctl?.ar) role = 'customer';
      else if (ctl?.ap) role = 'vendor';
      return { name, role, count: v.customer + v.vendor + v.employee + v.other };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const views: GlAccountView[] = accounts.map((a) => {
    const t = typeOf.get(a.key)!;
    const o = own.get(a.key)!;
    return {
      key: a.key,
      label: a.label,
      number: a.number,
      name: a.name,
      fullName: a.fullName,
      parentKey: a.parentKey,
      depth: a.depth,
      order: a.order,
      qbType: t.t,
      typeSource: t.source,
      confidence: t.confidence,
      typeReason: t.reason,
      sign: signOf.get(a.key)!.s,
      signSource: signOf.get(a.key)!.src,
      beginning: toAmountString(ownBegin.get(a.key)!),
      ending: toAmountString(ownEnd.get(a.key)!),
      debits: toAmountString(o.dr),
      credits: toAmountString(o.cr),
      lineCount: a.lines.length,
      tbBalance: tbBalance.has(a.key) ? toAmountString(tbBalance.get(a.key)!) : ref?.kind === 'trial-balance' ? '0.00' : null,
    };
  });

  if (review.length) {
    warnings.push(
      `${review.length} transaction group(s) could not be matched into balanced entries. They are listed for review and will NOT be posted.`,
    );
  }

  return {
    meta: {
      companyName: report.companyName,
      title: report.title,
      periodStart: periodStart ?? null,
      periodEnd: periodEnd ?? null,
      periodLabel: report.period.label,
      firstDate,
      lastDate,
      columns: report.columns,
      convention,
    },
    accounts: views,
    transactions,
    review,
    names,
    classes: [...classes].sort(),
    totals: {
      lineDebits: toAmountString(lineDebits),
      lineCredits: toAmountString(lineCredits),
      beginningSum: toAmountString(beginningSum),
      endingSum: toAmountString(endingSum),
      reportTotalDebit: report.grandTotal?.debit ?? null,
      reportTotalCredit: report.grandTotal?.credit ?? null,
    },
    stats: {
      lines: allLines.length,
      zeroLines,
      transactions: transactions.length,
      reviewItems: review.length,
      reviewLines: review.reduce((n, r) => n + r.lines.length, 0),
    },
    reference: ref
      ? { kind: ref.kind, asOf: ref.asOf, matched: refMatched, unmatched: refUnmatched }
      : undefined,
    tbUnmatched,
    // A QuickBooks Online ledger is refused with that one message (see parseGlGrid): the checks
    // above were run on accounts that never closed, and their errors would only bury it.
    errors: report.errors.includes(ONLINE_LEDGER_NOT_READ) ? [ONLINE_LEDGER_NOT_READ] : errors,
    warnings,
  };
}
