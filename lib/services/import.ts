/**
 * Bank file import service — parse, dedupe, and stage bank transactions.
 *
 * Supports OFX (Open Financial Exchange), QFX (Quicken/Web Connect — OFX with an Intuit
 * header), QBO (QuickBooks Online export, which is OFX/SGML), and CSV. Parsed rows land in
 * the `bank_transactions` staging table with `matched = false`.
 * Categorization rules are applied immediately to set `suggestedAccountId`.
 *
 * IMPORTANT: No GL posting happens here. The reconcile/match step handles posting.
 */
import { createHash } from 'node:crypto';

// papaparse has no bundled types and @types/papaparse is not installed.
// We import via require and declare only the surface we use.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Papa = require('papaparse') as {
  parse<T>(
    input: string,
    config?: {
      header?: boolean;
      skipEmptyLines?: boolean;
      transformHeader?: (header: string) => string;
    },
  ): { data: T[]; errors: Array<{ message: string }>; meta?: { fields?: string[] } };
};
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { csvUnsafeText } from '@/lib/csv';
import { refreshPlannerStats } from '@/lib/db/plannerStats';
import { accounts, aiAutoApplied, bankAccounts, bankTransactions, fileImports, users } from '@/lib/db/schema';
import { currentEffectsMode } from '@/lib/effects';
import { Money, toAmountString } from '@/lib/money';
import { type ServiceContext, ServiceError, inTransaction, notFound, validation, writeAudit } from './_base';
import { listRules, matchRule } from './rules';
import { foreignCurrencyOfAccount } from './fxLedger';
import { listBaseCode } from './fxLines';

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export interface ParsedTransaction {
  /** OFX financial-institution transaction ID — used for dedupe. */
  fitId?: string;
  date: Date;
  description: string;
  /** Positive = credit to bank account (deposit); negative = debit (payment). */
  amount: string; // decimal string, stored directly in DB
  /** Payee from the file (OFX NAME/PAYEE, QIF P, CSV payee column, or a reviewed statement row). */
  payee?: string;
  /** Check number from OFX <CHECKNUM>, QIF N field, or CSV checkNumberCol. */
  checkNumber?: string;
  /** OFX <TRNTYPE> (CHECK, DEBIT, CREDIT, DEP, POS, ATM, XFER, FEE, INT, PAYMENT…). */
  trnType?: string;
  /**
   * The date earlier versions stored for this line when it differs from `date` (OFX times of day,
   * CSV dates without a format read as local midnight). Only used to recognize rows imported before
   * the date fix as duplicates; never stored.
   */
  legacyDate?: Date;
  /**
   * The description / fitId cell exactly as earlier versions read it, when it differs (they did
   * not drop the formula-guard apostrophe our exports add: "'-ATM" vs "-ATM"). Only used for the
   * same duplicate check; never stored.
   */
  legacyDescription?: string;
  legacyFitId?: string;
}

/** 'qfx' (Quicken/Web Connect) is structurally identical to OFX and parsed the same way; 'qif' is Quicken Interchange Format. */
export type FileType = 'ofx' | 'qfx' | 'qbo' | 'qif' | 'csv' | 'rows';

export interface CsvMapping {
  /** Column name or 0-based index for each field. */
  dateCol: string | number;
  descriptionCol: string | number;
  amountCol: string | number;
  /** If the file has separate debit/credit columns, provide both; amountCol is ignored. */
  debitCol?: string | number;
  creditCol?: string | number;
  fitIdCol?: string | number;
  /** Moment/date-fns-style format hint, e.g. "MM/DD/YYYY". */
  dateFormat?: string;
  /** Number of leading lines to drop BEFORE the header row (bank export preambles). */
  skipRows?: number;
  /** Flip the sign of every amount (for banks that export withdrawals as positive). */
  flipSign?: boolean;
  /** Decimal separator used in amounts ('.' default; ',' for European CSV exports like "1.234,56"). */
  decimalSeparator?: '.' | ',';
  /** Optional payee column (kept as the line's payee, used by rules and suggestions). */
  payeeCol?: string | number;
  /** Optional memo column (added to the description). */
  memoCol?: string | number;
  /** Optional check number column (stored as checkNumber and prefixed "Check #1234"). */
  checkNumberCol?: string | number;
}

/**
 * A transaction of the file that the database refused, so it was left out of the import. Kept in
 * file_imports.error_log and returned with the summary: a count alone did not say which lines
 * were missing or why.
 */
export interface ImportErrorRow {
  /** Its place among the file's transactions (1 = the first one read). */
  line: number;
  /** The line's date (YYYY-MM-DD), description and amount, as read from the file. */
  date: string;
  description: string;
  amount: string;
  /** Why it was refused. */
  error: string;
}

export interface ImportSummary {
  fileImportId: string;
  parsed: number;
  imported: number;
  skippedDupes: number;
  errors: number;
  /** The lines counted in `errors`, each with the reason (present when `errors` is above 0). */
  errorRows?: ImportErrorRow[];
  /** Lines the AI posted by itself right after the import (auto-posting on, confidence at/above the bar). */
  autoPosted?: number;
  /** Ending ledger balance captured from an OFX/QBO <LEDGERBAL>, when present. */
  ledgerBalance?: string | null;
  ledgerBalanceDate?: string | null;
}

// ---------------------------------------------------------------------------
// OFX / QBO date parsing
// ---------------------------------------------------------------------------

/**
 * Parse an OFX DTPOSTED value. Formats observed in the wild:
 *   20240115120000.000[-5:EST]  (full with tz offset — we strip and parse as UTC)
 *   20240115120000
 *   20240115
 */
function parseOFXDate(raw: string): Date {
  // Strip everything after the dot (fractional seconds + tz annotation).
  // Also drop a "[tz]" annotation that directly follows the time (no fractional part).
  const clean = raw.trim().replace(/[.[].*$/, '');
  const year = Number(clean.slice(0, 4));
  const month = Number(clean.slice(4, 6));
  const day = Number(clean.slice(6, 8));
  if (!/^\d{8}/.test(clean) || !isCalendarDay(year, month, day)) return new Date(NaN);
  // Date-only, UTC midnight of the posting day (the app's date convention). Keeping the time of
  // day (often 12:00:00) would push the line outside "as of <that day>" filters.
  return new Date(Date.UTC(year, month - 1, day));
}

/**
 * The date earlier versions stored for a DTPOSTED (time of day kept, read as UTC). Only used to
 * recognize lines imported before the date fix as duplicates (see importTransactions).
 */
function legacyOFXDate(raw: string): Date {
  const clean = raw.trim().replace(/\..*$/, '');
  const year = clean.slice(0, 4);
  const month = clean.slice(4, 6);
  const day = clean.slice(6, 8);
  const hour = clean.slice(8, 10) || '00';
  const min = clean.slice(10, 12) || '00';
  const sec = clean.slice(12, 14) || '00';
  return new Date(`${year}-${month}-${day}T${hour}:${min}:${sec}Z`);
}

/** `legacy` when it is a valid date different from `date` (else undefined). */
function legacyIfDifferent(date: Date, legacy: Date): Date | undefined {
  return !isNaN(legacy.getTime()) && legacy.getTime() !== date.getTime() ? legacy : undefined;
}

// ---------------------------------------------------------------------------
// Amounts and calendar days
// ---------------------------------------------------------------------------

/**
 * A bank file's amount cell → a 2dp string: "1,234.56", "$1,234.56", "-12.50", "12.50-",
 * "(12.50)", "+5". `null` for a cell with no digits at all (blank, or the "-" / "—" / "N/A" some
 * banks print in an empty Debit or Credit cell); 'bad' for anything else that is not a number.
 * decimal.js reads "NaN" and "Infinity" as numbers, and Postgres stores NaN in a numeric
 * column, so a cell is only money when it really looks like money.
 */
export function readBankAmount(
  raw: unknown,
  opts?: { decimalSeparator?: '.' | ',' },
): string | null | 'bad' {
  if (typeof raw !== 'string' && typeof raw !== 'number') return raw == null ? null : 'bad';
  // Spaces may surround the sign, brackets and currency symbol; inside the number a comma is a
  // thousands separator in the US form (1,234.56) unless decimalSeparator is ','.
  let s = String(raw).trim();
  if (!/\d/.test(s)) return s === '' || /^[-–—]+$|^n\/?a$/i.test(s) ? null : 'bad';
  const CURR_PREFIX = /^(?:(?:US|CA|AU|NZ|HK|SG|MX|C|A|S)\$|[€£¥₹$]|(?:USD|CAD|EUR|GBP|AUD|NZD|JPY|CHF|MXN)\s+)\s*/i;
  const CURR_SUFFIX = /\s*(?:USD|CAD|EUR|GBP|AUD|NZD|JPY|CHF|MXN|[€£¥₹$])$/i;
  let neg = false;
  // Strip currency symbol that precedes parentheses, e.g. "$(12.50)" or "€(12.50)".
  s = s.replace(CURR_PREFIX, '');
  if (s.startsWith('(') && s.endsWith(')')) {
    neg = true;
    s = s.slice(1, -1).trim();
  }
  if (s.endsWith('-')) {
    neg = true;
    s = s.slice(0, -1).trim();
  }
  if (s.startsWith('-')) {
    // "(-12.50)" stays negative — do not double-negate into positive.
    neg = true;
    s = s.slice(1).trim();
  } else if (s.startsWith('+')) {
    s = s.slice(1).trim();
  }
  s = s.replace(CURR_PREFIX, '');
  if (s.startsWith('-')) {
    // "$-12.50" / "€-12.50"
    neg = true;
    s = s.slice(1).trim();
  }
  // "125.00 CR" / "125.00 DR" (statement style, as the PDF statement reader accepts): a credit is
  // money in, a debit money out.
  const crdr = /\s*(CR|DR)\.?$/i.exec(s);
  if (crdr) {
    if (crdr[1].toUpperCase() === 'DR') neg = true;
    s = s.slice(0, crdr.index).trim().replace(CURR_PREFIX, '');
  }
  s = s.replace(CURR_SUFFIX, '').trim();
  if (opts?.decimalSeparator === ',') {
    if (!/^((\d{1,3}([.\s\u00a0]\d{3})+|\d+)(,\d+)?|,\d+)$/.test(s)) return 'bad';
    s = s.replace(/[.\s\u00a0]/g, '').replace(',', '.');
  } else {
    if (!/^((\d{1,3}(,\d{3})+|\d+)(\.\d+)?|\.\d+)$/.test(s)) return 'bad';
    s = s.replace(/,/g, '');
  }
  const v = Money.round2(s);
  return toAmountString(neg && !v.isZero() ? v.negated() : v);
}

/** True when y-m-d (1-based month) names a real calendar day (no Feb 30, no 31 April). */
function isCalendarDay(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// ---------------------------------------------------------------------------
// OFX / QBO SGML parser (line-based; does NOT require XML conversion)
// ---------------------------------------------------------------------------

/**
 * Minimal recursive-descent parser for OFX/QBO SGML.
 *
 * Real-world OFX/QBO files use SGML with unclosed leaf tags — they cannot be
 * processed by an XML parser without a brittle regex-replacement pass that
 * re-breaks on its own output.  Instead we walk the file line-by-line:
 *   <CONTAINER>       → push a new object onto the stack
 *   </CONTAINER>      → pop back to parent
 *   <LEAF>value       → assign value to current object
 *
 * When the same leaf or container tag appears more than once at the same level
 * (as STMTTRN always does) we promote the value to an array automatically.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OFXNode = Record<string, any>;

/**
 * Deepest nesting of container tags accepted. A real bank or credit-card file nests under 10
 * levels (OFX › BANKMSGSRSV1 › STMTTRNRS › STMTRS › BANKTRANLIST › STMTTRN › …), and an empty
 * SGML leaf left open adds one level only until its parent closes. A file nested deeper is not a
 * statement: refusing it keeps a hostile file from tying up the server.
 */
export const OFX_MAX_DEPTH = 64;

/**
 * Standard OFX 1.x / 2.x leaf elements. Treating empty occurrences (e.g. `<CHECKNUM>\n`,
 * `<FITID></FITID>`, `<MEMO/>`) as string leaves instead of container objects stops them from
 * swallowing following siblings or turning into `"[object Object]"`.
 */
const OFX_LEAF_TAGS = new Set([
  'CODE', 'SEVERITY', 'MESSAGE', 'DTSERVER', 'LANGUAGE', 'DTPROFUP', 'DTACCTUP',
  'ORG', 'FID', 'INTU.BID', 'INTU.USERID', 'TRNUID', 'CLTCOOKIE', 'CURDEF',
  'BANKID', 'BRANCHID', 'ACCTID', 'ACCTTYPE', 'ACCTKEY', 'DTSTART', 'DTEND',
  'TRNTYPE', 'DTPOSTED', 'DTUSER', 'DTAVAIL', 'TRNAMT', 'FITID', 'CORRECTFITID',
  'CORRECTACTION', 'SRVRTID', 'CHECKNUM', 'REFNUM', 'SIC', 'PAYEEID', 'NAME',
  'EXTDNAME', 'MEMO', 'BALAMT', 'DTASOF', 'ADDR1', 'ADDR2', 'ADDR3', 'CITY',
  'STATE', 'POSTALCODE', 'COUNTRY', 'PHONE', 'CURRATE', 'CURSYM', 'CATEGORY',
  'INV401KSOURCE', 'MKTGINFO', 'CCSTMTEND',
]);

/** Single-pass decode of XML/HTML entities used in OFX/QBO names & memos (`&amp;`, `&#39;`, etc.). */
function decodeOfxEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (full, ent: string) => {
    const low = ent.toLowerCase();
    if (low === 'amp') return '&';
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low === 'nbsp') return ' ';
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    return full;
  });
}

/** Extract a clean trimmed string WITHOUT decoding XML/HTML entities (for pre-v1.9.1 dedupe keys). */
function rawLeafString(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) {
    return v
      .map((item) => rawLeafString(item))
      .filter(Boolean)
      .join(' ')
      .trim();
  }
  return '';
}

/** Extract a clean trimmed string from an OFX node with XML/HTML entities decoded; never produces `"[object Object]"`. */
function leafString(v: unknown): string {
  return decodeOfxEntities(rawLeafString(v));
}

function addChild(obj: OFXNode, tag: string, val: unknown): void {
  const existing = obj[tag];
  if (existing === undefined) obj[tag] = val;
  else if (Array.isArray(existing)) existing.push(val);
  else obj[tag] = [existing, val];
}

function isAsciiLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isTagNameChar(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 /* _ */ ||
    c === 46 /* . */ ||
    c === 58 /* : */ ||
    c === 45 /* - */
  );
}

function isWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/**
 * True when the `<` at `idx` starts a real SGML/XML tag, comment, PI, or CDATA rather than a raw
 * literal `<` inside leaf text (e.g. `<MEMO>PAYMENT < 30 DAYS` or `<MEMO>COST <$5`).
 * Runs in O(tag length) with zero allocations so hostile 200k-tag inputs stay sub-second.
 */
function isMarkupStart(body: string, idx: number): boolean {
  const len = body.length;
  if (idx + 1 >= len) return false;
  const c1 = body.charCodeAt(idx + 1);

  // Processing instruction <?...?>
  if (c1 === 63 /* ? */) return true;

  // Comment <!--, CDATA <![CDATA[, or <!DOCTYPE ...>
  if (c1 === 33 /* ! */) {
    if (body.startsWith('<!--', idx) || body.startsWith('<![CDATA[', idx)) return true;
    if (!isAsciiLetter(body.charCodeAt(idx + 2))) return false;
    for (let j = idx + 3; j < len && j < idx + 256; j++) {
      const ch = body.charCodeAt(j);
      if (ch === 60 /* < */) return false;
      if (ch === 62 /* > */) return true;
    }
    return false;
  }

  // Closing tag: </TAG> (optional trailing whitespace, no '<' before '>')
  if (c1 === 47 /* / */) {
    if (idx + 2 >= len || !isAsciiLetter(body.charCodeAt(idx + 2))) return false;
    let j = idx + 3;
    while (j < len && isTagNameChar(body.charCodeAt(j))) j++;
    while (j < len && isWs(body.charCodeAt(j))) j++;
    return j < len && body.charCodeAt(j) === 62 /* > */;
  }

  // Opening or self-closing tag: <TAG>, <TAG/>, or <TAG attr="val" ...>
  if (!isAsciiLetter(c1)) return false;
  let j = idx + 2;
  while (j < len && isTagNameChar(body.charCodeAt(j))) j++;

  while (j < len) {
    let sawWs = false;
    while (j < len && isWs(body.charCodeAt(j))) {
      sawWs = true;
      j++;
    }
    if (j >= len) return false;
    const ch = body.charCodeAt(j);
    if (ch === 62 /* > */) return true;
    if (ch === 47 /* / */) return j + 1 < len && body.charCodeAt(j + 1) === 62 /* > */;
    // XML attribute: must be separated by whitespace and have name="value" or name='value'
    if (!sawWs) return false;
    if (!isAsciiLetter(ch) && ch !== 95 /* _ */) return false;
    j++;
    while (j < len && isTagNameChar(body.charCodeAt(j))) j++;
    while (j < len && isWs(body.charCodeAt(j))) j++;
    if (j >= len || body.charCodeAt(j) !== 61 /* = */) return false;
    j++;
    while (j < len && isWs(body.charCodeAt(j))) j++;
    if (j >= len) return false;
    const quote = body.charCodeAt(j);
    if (quote !== 34 /* " */ && quote !== 39 /* ' */) return false;
    j++;
    while (j < len && body.charCodeAt(j) !== quote) {
      if (body.charCodeAt(j) === 60 /* < */) return false;
      j++;
    }
    if (j >= len) return false;
    j++; // closing quote
  }
  return false;
}

/**
 * Linear O(N) SGML + XML tokenizer for OFX / QBO / QFX files.
 * Handles:
 *  - SGML unclosed leaf tags (`<TRNAMT>-12.50\n<NAME>ACME`)
 *  - OFX 2.x XML with attributes (`<OFX xmlns="...">`), comments (`<!-- -->`), CDATA, and self-closing tags (`<MEMO/>`)
 *  - Empty SGML/XML leaf tags (`<CHECKNUM>\n`, `<FITID></FITID>`) without creating `{}` containers
 *  - Raw unescaped `<` inside leaf text (`<MEMO>PAYMENT < 30 DAYS`, `<MEMO>COST <$5`)
 *  - Multiline leaf text (stored raw; entities decoded in `leafString` so legacy dedupe keys keep raw text)
 *  - Strict `OFX_MAX_DEPTH` nesting limit
 */
function parseOFXSgml(content: string): OFXNode {
  const stripped = content.replace(/^\uFEFF/, '');
  const startIdx = stripped.search(/<OFX[\s>/]/i);
  const body = startIdx === -1 ? stripped.trim() : stripped.slice(startIdx);

  const stack: Array<{ tag: string; obj: OFXNode }> = [];
  const root: OFXNode = {};
  let current: OFXNode = root;

  const len = body.length;
  let pos = 0;

  while (pos < len) {
    const lt = body.indexOf('<', pos);
    if (lt === -1) break;
    if (!isMarkupStart(body, lt)) {
      pos = lt + 1;
      continue;
    }
    pos = lt;

    // Processing instruction <?...?>
    if (body.charCodeAt(pos + 1) === 63 /* ? */) {
      const end = body.indexOf('?>', pos + 2);
      pos = end === -1 ? len : end + 2;
      continue;
    }

    // Comment <!-- ... --> or DOCTYPE / CDATA <! ... >
    if (body.charCodeAt(pos + 1) === 33 /* ! */) {
      if (body.startsWith('<!--', pos)) {
        const end = body.indexOf('-->', pos + 4);
        pos = end === -1 ? len : end + 3;
        continue;
      }
      if (body.startsWith('<![CDATA[', pos)) {
        const end = body.indexOf(']]>', pos + 9);
        pos = end === -1 ? len : end + 3;
        continue;
      }
      const end = body.indexOf('>', pos + 2);
      pos = end === -1 ? len : end + 1;
      continue;
    }

    const gt = body.indexOf('>', pos + 1);
    if (gt === -1) break;
    const inside = body.slice(pos + 1, gt).trim();
    pos = gt + 1;
    if (!inside) continue;

    // Closing tag: </TAG>
    if (inside.charCodeAt(0) === 47 /* / */) {
      const rawName = inside.slice(1).trim();
      const colonIdx = rawName.indexOf(':');
      const tag = (colonIdx === -1 ? rawName : rawName.slice(colonIdx + 1)).toUpperCase();
      if (!/^[A-Z0-9_.-]+$/.test(tag)) continue;
      let matchIdx = -1;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].tag === tag) {
          matchIdx = k;
          break;
        }
      }
      if (matchIdx !== -1) {
        stack.length = matchIdx;
        current = stack.length > 0 ? stack[stack.length - 1].obj : root;
      }
      continue;
    }

    // Self-closing XML tag: <TAG .../>
    const selfClosing = inside.endsWith('/');
    const head = selfClosing ? inside.slice(0, -1).trim() : inside;
    const nameMatch = /^([A-Z0-9_.:-]+)/i.exec(head);
    if (!nameMatch) continue;
    const rawTagName = nameMatch[1];
    const colonIdx = rawTagName.indexOf(':');
    const tag = (colonIdx === -1 ? rawTagName : rawTagName.slice(colonIdx + 1)).toUpperCase();

    if (selfClosing) {
      if (OFX_LEAF_TAGS.has(tag)) addChild(current, tag, '');
      continue;
    }

    // Read text content until the next real tag/markup (preserving raw literal '<' in text and
    // supporting CDATA segments).
    let rawText = '';
    let scan = pos;
    while (scan < len) {
      const nextLt = body.indexOf('<', scan);
      if (nextLt === -1) {
        rawText += body.slice(scan);
        scan = len;
        break;
      }
      if (body.startsWith('<![CDATA[', nextLt)) {
        rawText += body.slice(scan, nextLt);
        const cdataEnd = body.indexOf(']]>', nextLt + 9);
        if (cdataEnd !== -1) {
          rawText += body.slice(nextLt + 9, cdataEnd);
          scan = cdataEnd + 3;
          continue;
        }
        rawText += body.slice(nextLt + 9);
        scan = len;
        break;
      }
      if (isMarkupStart(body, nextLt)) {
        rawText += body.slice(scan, nextLt);
        scan = nextLt;
        break;
      }
      // Raw literal '<' in leaf text (e.g. "< 30 DAYS" or "<$5"): keep it as text.
      rawText += body.slice(scan, nextLt + 1);
      scan = nextLt + 1;
    }
    pos = scan;

    const trimmed = rawText.replace(/\r?\n\s*/g, ' ').trim();
    if (trimmed.length > 0) {
      addChild(current, tag, trimmed);
      // Consume an immediate matching XML closing tag </TAG> if present.
      if (pos < len && body.charCodeAt(pos) === 60 && body.charCodeAt(pos + 1) === 47) {
        const closeGt = body.indexOf('>', pos + 2);
        if (closeGt !== -1) {
          const closeRaw = body.slice(pos + 2, closeGt).trim();
          const closeColon = closeRaw.indexOf(':');
          const closeTag = (closeColon === -1 ? closeRaw : closeRaw.slice(closeColon + 1)).toUpperCase();
          if (closeTag === tag) pos = closeGt + 1;
        }
      }
      continue;
    }

    // Empty known leaf tag (e.g. `<CHECKNUM>\n` or `<FITID></FITID>`): record empty string and
    // do not push a container frame.
    if (OFX_LEAF_TAGS.has(tag)) {
      addChild(current, tag, '');
      if (pos < len && body.charCodeAt(pos) === 60 && body.charCodeAt(pos + 1) === 47) {
        const closeGt = body.indexOf('>', pos + 2);
        if (closeGt !== -1) {
          const closeRaw = body.slice(pos + 2, closeGt).trim();
          const closeColon = closeRaw.indexOf(':');
          const closeTag = (closeColon === -1 ? closeRaw : closeRaw.slice(closeColon + 1)).toUpperCase();
          if (closeTag === tag) pos = closeGt + 1;
        }
      }
      continue;
    }

    // Container opening tag: enforce nesting limit BEFORE creating or skipping containers.
    if (stack.length >= OFX_MAX_DEPTH) {
      throw new Error(`its sections are nested more than ${OFX_MAX_DEPTH} levels deep, so it is not a bank statement file`);
    }
    const newObj: OFXNode = {};
    addChild(current, tag, newObj);
    stack.push({ tag, obj: newObj });
    current = newObj;
  }

  return root;
}

/** A value that may be one node or several (SGML repeats become arrays). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const many = (v: any): any[] => (Array.isArray(v) ? v : v ? [v] : []);

interface ParsedOFXStatement {
  index: number;
  kind: 'bank' | 'credit_card';
  acctId: string | null;
  acctType: string | null;
  bankId: string | null;
  currency: string | null;
  fiOrg: string | null;
  intuBid: string | null;
  dtStart: string | null;
  dtEnd: string | null;
  ledgerBalance: string | null;
  ledgerBalanceDate: string | null;
  availableBalance: string | null;
  availableBalanceDate: string | null;
  tranList: OFXNode | null;
}

function safeOfxBal(raw: unknown): string | null {
  const s = leafString(raw);
  if (!s) return null;
  try {
    return ofxAmount(s, 0);
  } catch {
    return null;
  }
}

function safeOfxIsoDate(raw: unknown): string | null {
  const s = leafString(raw);
  if (!s) return null;
  const d = parseOFXDate(s);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/**
 * Every statement in the file with account identity, currency, date range, balances, and
 * BANKTRANLIST. Handles bank (BANKMSGSRSV1) and credit-card (CREDITCARDMSGSRSV1) message sets,
 * each with one or several statements — a bank's "download all accounts" Web Connect file holds
 * one per account.
 */
function findStatements(doc: OFXNode): ParsedOFXStatement[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d = doc as any;
  const sonrs = many(d?.OFX?.SIGNONMSGSRSV1)[0]?.SONRS;
  const fiOrg = leafString(sonrs?.FI?.ORG) || null;
  const intuBid = leafString(sonrs?.['INTU.BID']) || null;
  const out: ParsedOFXStatement[] = [];

  for (const msgSet of many(d?.OFX?.BANKMSGSRSV1)) {
    for (const rs of many(msgSet?.STMTTRNRS)) {
      for (const st of many(rs?.STMTRS)) {
        const cur = leafString(st?.CURDEF).toUpperCase();
        out.push({
          index: out.length,
          kind: 'bank',
          acctId: leafString(st?.BANKACCTFROM?.ACCTID) || null,
          acctType: leafString(st?.BANKACCTFROM?.ACCTTYPE).toUpperCase() || null,
          bankId: leafString(st?.BANKACCTFROM?.BANKID) || null,
          currency: /^[A-Z]{3}$/.test(cur) ? cur : null,
          fiOrg,
          intuBid,
          dtStart: safeOfxIsoDate(st?.BANKTRANLIST?.DTSTART),
          dtEnd: safeOfxIsoDate(st?.BANKTRANLIST?.DTEND),
          ledgerBalance: safeOfxBal(st?.LEDGERBAL?.BALAMT),
          ledgerBalanceDate: safeOfxIsoDate(st?.LEDGERBAL?.DTASOF),
          availableBalance: safeOfxBal(st?.AVAILBAL?.BALAMT),
          availableBalanceDate: safeOfxIsoDate(st?.AVAILBAL?.DTASOF),
          tranList: st?.BANKTRANLIST ?? null,
        });
      }
    }
  }
  for (const msgSet of many(d?.OFX?.CREDITCARDMSGSRSV1)) {
    for (const rs of many(msgSet?.CCSTMTTRNRS)) {
      for (const st of many(rs?.CCSTMTRS)) {
        const cur = leafString(st?.CURDEF).toUpperCase();
        out.push({
          index: out.length,
          kind: 'credit_card',
          acctId: leafString(st?.CCACCTFROM?.ACCTID) || null,
          acctType: 'CREDITCARD',
          bankId: null,
          currency: /^[A-Z]{3}$/.test(cur) ? cur : null,
          fiOrg,
          intuBid,
          dtStart: safeOfxIsoDate(st?.BANKTRANLIST?.DTSTART),
          dtEnd: safeOfxIsoDate(st?.BANKTRANLIST?.DTEND),
          ledgerBalance: safeOfxBal(st?.LEDGERBAL?.BALAMT),
          ledgerBalanceDate: safeOfxIsoDate(st?.LEDGERBAL?.DTASOF),
          availableBalance: safeOfxBal(st?.AVAILBAL?.BALAMT),
          availableBalanceDate: safeOfxIsoDate(st?.AVAILBAL?.DTASOF),
          tranList: st?.BANKTRANLIST ?? null,
        });
      }
    }
  }
  return out;
}

const digitsOf = (s: string | null | undefined) => String(s ?? '').replace(/\D/g, '');

function maskAcctId(acctId: string | null | undefined): string | null {
  if (!acctId) return null;
  const d = digitsOf(acctId);
  if (d.length >= 4) return `••••${d.slice(-4)}`;
  return acctId;
}

function assertStatementAccountMatch(
  stmt: ParsedOFXStatement,
  accountNumber: string | null | undefined,
  allowAccountMismatch?: boolean,
): void {
  if (allowAccountMismatch) return;
  const want = digitsOf(accountNumber);
  const got = digitsOf(stmt.acctId);
  if (want.length >= 4 && got.length >= 4 && got !== want && got.slice(-4) !== want.slice(-4)) {
    throw new ServiceError(
      'VALIDATION',
      `This file is for account …${got.slice(-4)}, not this bank account (…${want.slice(-4)}). Pick the matching bank account, or correct the account number on this one.`,
    );
  }
}

/**
 * Pick the statement to import. Supports an explicit `statementIndex` (from the Web Connect
 * preview modal on multi-account files), or matches by `accountNumber`. Even when
 * `statementIndex` is provided, still refuses a clear account-number mismatch unless
 * `opts.allowAccountMismatch` is explicitly set, so picking another statement cannot accidentally
 * stage one account's lines into another bank account.
 */
function pickStatement(
  statements: ParsedOFXStatement[],
  accountNumber: string | null | undefined,
  statementIndex?: number,
  opts?: { allowAccountMismatch?: boolean },
): ParsedOFXStatement | null {
  if (statements.length === 0) return null;
  if (statementIndex !== undefined && Number.isInteger(statementIndex)) {
    if (statementIndex < 0 || statementIndex >= statements.length) {
      throw new ServiceError('VALIDATION', `Statement #${statementIndex + 1} was not found in this file.`);
    }
    const chosen = statements[statementIndex];
    assertStatementAccountMatch(chosen, accountNumber, opts?.allowAccountMismatch);
    return chosen;
  }
  const want = digitsOf(accountNumber);
  if (statements.length === 1) {
    // One account in the file: still refuse it when it is clearly ANOTHER account (the Checking
    // download picked onto Savings stages every line in the wrong register, and re-importing it
    // into the right one later would stage them twice — duplicates are found per bank account).
    assertStatementAccountMatch(statements[0], accountNumber, opts?.allowAccountMismatch);
    return statements[0];
  }
  if (want) {
    const exact = statements.filter((st) => digitsOf(st.acctId) === want);
    if (exact.length === 1) return exact[0];
    const last4 = statements.filter((st) => want.length >= 4 && digitsOf(st.acctId).slice(-4) === want.slice(-4));
    if (exact.length === 0 && last4.length === 1) return last4[0];
  }
  const ends = statements.map((st) => (st.acctId ? `…${digitsOf(st.acctId).slice(-4) || st.acctId}` : 'an unnamed account')).join(', ');
  throw new ServiceError(
    'VALIDATION',
    `This file has statements for ${statements.length} accounts (${ends}), and none of them is this bank account's number. Pick the matching statement, download one account at a time, or enter this account's number on the bank account.`,
  );
}

/**
 * An OFX TRNAMT as a 2dp string. Supports decimal period or comma ("-12,50"), thousands commas
 * ("1,234.56"), leading/trailing signs ("12.50-"), and refuses non-numeric values loudly.
 */
function ofxAmount(raw: unknown, index: number): string {
  let s = String(raw ?? '').trim();
  let neg = false;
  if (s.endsWith('-')) {
    neg = true;
    s = s.slice(0, -1).trim();
  }
  if (s.startsWith('-')) {
    neg = true;
    s = s.slice(1).trim();
  } else if (s.startsWith('+')) {
    s = s.slice(1).trim();
  }
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  else if (/^\d*,\d+$/.test(s)) s = s.replace(',', '.');
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(s)) {
    throw new ServiceError('VALIDATION', `Transaction ${index + 1}: "${String(raw ?? '').trim().slice(0, 40)}" is not an amount (TRNAMT).`);
  }
  const v = Money.round2(s);
  return toAmountString(neg && !v.isZero() ? v.negated() : v);
}

function parseOFXStatementTxns(stmt: ParsedOFXStatement | null, flipSign = false): ParsedTransaction[] {
  const stmtList = stmt?.tranList;
  if (!stmtList) return [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawTxns: any[] = many(stmtList.STMTTRN);

  return rawTxns.map((t, i) => {
    const fitIdRaw = leafString(t.FITID);
    const fitId = fitIdRaw || undefined;
    const rawFitIdUndecoded = rawLeafString(t.FITID) || undefined;
    const legacyFitId = fitId && rawFitIdUndecoded && rawFitIdUndecoded !== fitId ? rawFitIdUndecoded : undefined;
    const dtPosted = leafString(t.DTPOSTED) || leafString(t.DTUSER);
    if (!dtPosted) throw new ServiceError('VALIDATION', `Transaction ${i + 1}: missing DTPOSTED.`);
    const date = parseOFXDate(dtPosted);
    if (isNaN(date.getTime())) {
      throw new ServiceError('VALIDATION', `Transaction ${i + 1}: "${dtPosted.slice(0, 40)}" is not a date (DTPOSTED).`);
    }
    let amount = ofxAmount(t.TRNAMT, i);
    if (flipSign) amount = toAmountString(Money.neg(amount));

    // Structured <PAYEE><NAME>…</NAME></PAYEE> (OFX 1.x/2.x) or plain leaf <PAYEE> / <NAME>
    const payeeContainer =
      t.PAYEE && typeof t.PAYEE === 'object' && !Array.isArray(t.PAYEE)
        ? leafString(t.PAYEE.NAME) || leafString(t.PAYEE.EXTDNAME)
        : leafString(t.PAYEE);
    const name = leafString(t.NAME) || payeeContainer;
    const memo = leafString(t.MEMO);
    const memoDuplicate =
      Boolean(name && memo) &&
      (memo.toLowerCase() === name.toLowerCase() || name.toLowerCase().includes(memo.toLowerCase()));
    const description = [name, memoDuplicate ? '' : memo].filter(Boolean).join(' — ') || 'Imported transaction';
    const payee = (payeeContainer || name || '').slice(0, 255) || undefined;
    const checkNumber = leafString(t.CHECKNUM).slice(0, 50) || undefined;
    const trnType = leafString(t.TRNTYPE).toUpperCase().slice(0, 32) || undefined;
    const legacyDate = legacyIfDifferent(date, legacyOFXDate(dtPosted));

    // Pre-v1.9.1 OFX reader stored undecoded entity text and did not deduplicate MEMO against
    // NAME: keep the old description so re-importing FITID-less files from earlier versions still
    // matches existing csv-hash dedupe keys.
    const oldName = rawLeafString(t.NAME) || (typeof t.PAYEE === 'string' ? rawLeafString(t.PAYEE) : '');
    const oldMemo = rawLeafString(t.MEMO);
    const oldDescription = [oldName, oldMemo].filter(Boolean).join(' — ') || 'Imported transaction';
    const legacyDescription = oldDescription !== description ? oldDescription : undefined;

    return {
      fitId,
      date,
      description,
      amount,
      ...(payee ? { payee } : {}),
      ...(checkNumber ? { checkNumber } : {}),
      ...(trnType ? { trnType } : {}),
      ...(legacyDate ? { legacyDate } : {}),
      ...(legacyDescription !== undefined ? { legacyDescription } : {}),
      ...(legacyFitId !== undefined ? { legacyFitId } : {}),
    };
  });
}

function parseOFXDocument(content: string): { doc: OFXNode; statements: ParsedOFXStatement[] } {
  let doc: OFXNode;
  try {
    doc = parseOFXSgml(content);
  } catch (err) {
    throw new ServiceError('VALIDATION', `Failed to parse OFX/QBO content: ${(err as Error).message}`);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ofxRoot = (doc as any)?.OFX;
  if (!ofxRoot || typeof ofxRoot !== 'object') {
    throw new ServiceError('VALIDATION', 'No <OFX> root element found.');
  }

  const statements = findStatements(doc);
  if (statements.length === 0) {
    if (ofxRoot.INVSTMTMSGSRSV1) {
      throw new ServiceError(
        'VALIDATION',
        'This file is an investment/brokerage statement (INVSTMTMSGSRSV1). Ironbooks Web Connect imports checking, savings, and credit card statements.',
      );
    }
    const sonrsStatus = many(ofxRoot.SIGNONMSGSRSV1)[0]?.SONRS?.STATUS;
    const code = leafString(sonrsStatus?.CODE);
    const sev = leafString(sonrsStatus?.SEVERITY).toUpperCase();
    if (code && code !== '0' && sev === 'ERROR') {
      const msg = leafString(sonrsStatus?.MESSAGE) || `OFX sign-on error (code ${code})`;
      throw new ServiceError('VALIDATION', `Bank returned an OFX error: ${msg}`);
    }
  }

  // Guard against silent truncation: compare raw <STMTTRN> opening tags (outside comments/CDATA)
  // against the total STMTTRN rows parsed into statements.
  const stripped = content.replace(/^\uFEFF/, '');
  const startIdx = stripped.search(/<OFX[\s>/]/i);
  const body = startIdx === -1 ? stripped.trim() : stripped.slice(startIdx);
  const cleanBody = body.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const rawStmtTrnCount = (cleanBody.match(/<STMTTRN(?:\s[^<>]*)?>/gi) ?? []).length;
  const parsedStmtTrnCount = statements.reduce((sum, st) => sum + many(st.tranList?.STMTTRN).length, 0);
  if (rawStmtTrnCount > 0 && rawStmtTrnCount !== parsedStmtTrnCount) {
    throw new ServiceError(
      'VALIDATION',
      `OFX/QBO file appears malformed: found ${rawStmtTrnCount} <STMTTRN> transaction tags but could only read ${parsedStmtTrnCount}. Check for unescaped "<" or broken tags in the file.`,
    );
  }

  return { doc, statements };
}

/**
 * Parse an OFX, QFX, or QBO file and return normalized transaction rows.
 * Handles SGML (unclosed tags), XML (OFX 2.x), entities, structured <PAYEE>, <CHECKNUM>, and
 * multi-account Web Connect downloads.
 */
export function parseOFX(
  content: string,
  accountNumber?: string | null,
  opts?: { statementIndex?: number; flipSign?: boolean; allowAccountMismatch?: boolean },
): ParsedTransaction[] {
  const { statements } = parseOFXDocument(content);
  const stmt = pickStatement(statements, accountNumber, opts?.statementIndex, {
    allowAccountMismatch: opts?.allowAccountMismatch,
  });
  return parseOFXStatementTxns(stmt, opts?.flipSign);
}

/**
 * p1 fx: the statement currency declared by an OFX / QFX / QBO file (<CURDEF>), upper-cased, or
 * null when the file does not say. When `accountNumber` or `statementIndex` is supplied, reads
 * the selected statement's own `<CURDEF>` so multi-currency files validate accurately.
 */
export function parseOFXCurrency(
  content: string,
  accountNumber?: string | null,
  statementIndex?: number,
): string | null {
  try {
    const { statements } = parseOFXDocument(content);
    if (statements.length === 1) return statements[0].currency;
    if (statements.length > 1) {
      const picked = pickStatement(statements, accountNumber, statementIndex, { allowAccountMismatch: true });
      if (picked) return picked.currency;
    }
  } catch {
    // Fall back to direct regex for malformed/partial fragments (e.g. unit tests passing raw snippets).
  }
  const m = /<CURDEF>\s*([A-Za-z]{3})/i.exec(content);
  return m ? m[1].toUpperCase() : null;
}

/**
 * Alias so callers can name the format explicitly; QBO is structurally identical to OFX.
 */
export const parseQBO = parseOFX;

// ---------------------------------------------------------------------------
// QIF (Quicken Interchange Format) parser
// ---------------------------------------------------------------------------

/** Normalize a QIF date (`1/ 5'26`, `01/15/2026`, `15.01.2026`, `2026-01-15`) into clean numeric parts. */
function normalizeQifDate(raw: string): string {
  // Quicken uses apostrophe for 2000+ years (`01/15'26` or `1/ 5' 6` -> `01/15/2026` / `1/5/2006`).
  const s = raw.trim().replace(/\s+/g, '');
  const apos = /^(\d{1,2})([/.-])(\d{1,2})'(\d{1,2})$/.exec(s);
  if (apos) {
    const yr = 2000 + Number(apos[4]);
    return `${apos[1]}${apos[2]}${apos[3]}${apos[2]}${yr}`;
  }
  return s;
}

const QIF_TXN_TYPES = new Set(['type:bank', 'type:ccard', 'type:cash', 'type:oth a', 'type:oth l']);

/**
 * Parse a Quicken Interchange Format (.qif) bank or credit card export.
 * Supports `!Type:Bank`, `!Type:CCard`, `!Type:Cash`, `!Type:Oth A`, `!Type:Oth L`.
 * Refuses multi-account QIF exports instead of silently merging several accounts into one.
 */
export function parseQIF(content: string, opts?: { flipSign?: boolean }): ParsedTransaction[] {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  let currentType = '';
  let sawAnyDirective = false;
  let txnSectionCount = 0;
  const accountNames = new Map<string, string>();
  let accountBlockHadName = false;
  let accountBlockHadData = false;
  let unnamedAccountBlocks = 0;
  const rawRecords: Array<{ date: string; amount: string; payee: string; memo: string; checkNumber: string }> = [];
  let rec: { date: string; amount: string; payee: string; memo: string; checkNumber: string } | null = null;

  const flush = () => {
    if (!rec) return;
    if (rec.date || rec.amount || rec.payee || rec.memo) rawRecords.push(rec);
    rec = null;
  };

  const flushAccountBlock = () => {
    if (currentType === 'account' && accountBlockHadData && !accountBlockHadName) {
      unnamedAccountBlocks += 1;
    }
    accountBlockHadName = false;
    accountBlockHadData = false;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (line.startsWith('!')) {
      flush();
      flushAccountBlock();
      sawAnyDirective = true;
      const directive = line.slice(1).trim().toLowerCase();
      if (directive.startsWith('option:') || directive.startsWith('clear:')) {
        currentType = '';
        continue;
      }
      currentType = directive;
      if (currentType.startsWith('type:invst')) {
        throw new ServiceError('VALIDATION', 'This is an investment QIF file (!Type:Invst). Ironbooks imports checking, savings, cash, and credit card QIF files.');
      }
      if (QIF_TXN_TYPES.has(currentType)) {
        txnSectionCount += 1;
      }
      continue;
    }
    if (line.trim() === '^') {
      flush();
      flushAccountBlock();
      continue;
    }
    if (currentType === 'account') {
      accountBlockHadData = true;
      if (line[0] === 'N') {
        const acctName = line.slice(1).trim();
        if (acctName) {
          accountBlockHadName = true;
          const key = acctName.toLowerCase();
          if (!accountNames.has(key)) accountNames.set(key, acctName);
        }
      }
      continue;
    }
    // Ignore non-transaction metadata sections (!Type:Cat, !Type:Class, !Type:Memorized, etc.).
    if (!QIF_TXN_TYPES.has(currentType)) continue;
    if (!rec) rec = { date: '', amount: '', payee: '', memo: '', checkNumber: '' };
    const code = line[0];
    const val = line.slice(1).trim();
    if (code === 'D') rec.date = normalizeQifDate(val);
    else if (code === 'T' || (code === 'U' && !rec.amount)) rec.amount = val;
    else if (code === 'P') rec.payee = val;
    else if (code === 'M') rec.memo = val;
    else if (code === 'N') rec.checkNumber = val;
  }
  flush();
  flushAccountBlock();

  if (txnSectionCount > 1 || accountNames.size > 1 || unnamedAccountBlocks > 1) {
    const names = [...accountNames.values()];
    const detail = names.length > 0 ? ` (${names.join(', ')})` : '';
    throw new ServiceError(
      'VALIDATION',
      `This QIF file contains multiple accounts${detail}. Export one account at a time (or download a .QBO/.OFX Web Connect file) so transactions are not merged into one bank account.`,
    );
  }

  if (rawRecords.length === 0) {
    if (!sawAnyDirective) {
      throw new ServiceError('VALIDATION', 'Not a valid QIF file (missing !Type: header and transaction records).');
    }
    return [];
  }

  const autoFormat = detectNumericDateOrder(rawRecords.map((r) => r.date));

  return rawRecords.map((r, i) => {
    if (!r.date) throw new ServiceError('VALIDATION', `QIF transaction ${i + 1}: missing date (D).`);
    const date = autoFormat ? parseWithFormat(r.date, autoFormat) : parseLooseDate(r.date);
    if (isNaN(date.getTime())) {
      throw new ServiceError('VALIDATION', `QIF transaction ${i + 1}: cannot parse date "${r.date}".`);
    }
    const amt = readBankAmount(r.amount);
    if (amt === null || amt === 'bad') {
      throw new ServiceError('VALIDATION', `QIF transaction ${i + 1}: "${r.amount}" is not an amount (T).`);
    }
    const amount = opts?.flipSign ? toAmountString(Money.neg(amt)) : amt;
    const payee = r.payee.slice(0, 255) || undefined;
    const checkNumber = r.checkNumber && !/^(dep|eft|atm|pos|xfer|txfr|print|send)$/i.test(r.checkNumber)
      ? r.checkNumber.slice(0, 50)
      : undefined;
    const memoDup = Boolean(r.payee && r.memo && r.payee.toLowerCase() === r.memo.toLowerCase());
    const description =
      [checkNumber ? `Check #${checkNumber}` : '', r.payee, memoDup ? '' : r.memo].filter(Boolean).join(' — ') ||
      'Imported transaction';

    return {
      date,
      description,
      amount,
      ...(payee ? { payee } : {}),
      ...(checkNumber ? { checkNumber } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// CSV parser
// ---------------------------------------------------------------------------

/**
 * Parse a bank CSV export using the caller-supplied column mapping.
 * Positive amounts are deposits; negative are withdrawals (standard convention).
 * If debitCol/creditCol are provided, debits are stored as negative and credits as positive.
 */
/**
 * Parse a date string against an explicit format hint (e.g. "DD/MM/YYYY", "MM-DD-YYYY",
 * "YYYY/MM/DD"). Tokenizes both the format and the value on / - . and assigns components by
 * the format token, building a UTC date (mirroring parseOFXDate to avoid local-tz drift).
 * Returns an Invalid Date on any structural mismatch so the caller surfaces a VALIDATION error.
 */
function parseWithFormat(rawDate: string, format: string): Date {
  const sep = /[/.\-]/;
  const fmtTokens = format.split(sep);
  const valTokens = rawDate.split(sep);
  if (fmtTokens.length !== valTokens.length) return new Date(NaN);

  let day = 1;
  let month = 1;
  let year = 1970;
  for (let k = 0; k < fmtTokens.length; k++) {
    const t = fmtTokens[k].trim().toUpperCase();
    const raw = valTokens[k].trim();
    const v = parseInt(raw, 10);
    if (Number.isNaN(v)) return new Date(NaN);
    if (t.startsWith('D')) day = v;
    else if (t.startsWith('M')) month = v;
    else if (t.startsWith('Y')) year = raw.length === 2 ? 2000 + v : v;
  }
  // A real calendar day only: Date.UTC would move "31/04" to May 1 and "02/30" into March.
  if (!isCalendarDay(year, month, day)) return new Date(NaN);
  return new Date(Date.UTC(year, month - 1, day));
}

/**
 * Parse a CSV date with no format hint as a calendar DAY at UTC midnight — the day the bank
 * printed:
 *   - a value that starts with an ISO date ("2024-01-31", "2024-01-31T23:30:00-05:00"): that date,
 *     whatever time or zone follows (converting "23:30 -05:00" to UTC would make it Feb 1);
 *   - another value with an explicit zone (Z / GMT / UTC / ±hh:mm): the wall-clock day in that zone;
 *   - anything else ("01/31/2024", parsed by the engine as LOCAL time): the local calendar day
 *     (east of UTC, local midnight is the previous UTC day).
 */
function parseLooseDate(rawDate: string): Date {
  const s = rawDate.trim();
  // A bare number: an Excel serial day (a CSV re-saved from Excel: 46053 = 2026-01-31) or a
  // YYYYMMDD stamp; any other number is no date (the engine read "46053" as the year 46053).
  if (/^\d+$/.test(s)) {
    const ymd8 = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
    if (ymd8) {
      const [y, m, dd] = [Number(ymd8[1]), Number(ymd8[2]), Number(ymd8[3])];
      return y >= 1900 && isCalendarDay(y, m, dd) ? new Date(Date.UTC(y, m - 1, dd)) : new Date(NaN);
    }
    const serial = Number(s);
    if (s.length === 5 && serial >= 20000 && serial <= 80000) return new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000);
    return new Date(NaN);
  }
  // A date needs its year: the engine fills in 2001 for "01/31", "Jan 31" or "31 Jan".
  if (!writesYear(s)) return new Date(NaN);
  const d = new Date(rawDate);
  if (isNaN(d.getTime())) return d;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(s);
  if (iso) {
    // The engine rolls an impossible day over ("2026-02-30" → March 2): refuse it instead.
    if (!isCalendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]))) return new Date(NaN);
    return new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));
  }
  // The zone must follow a time of day, so a date part like "01-31-2024" is never read as one.
  const zone = /\d:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:(Z|GMT|UTC)|(?:GMT|UTC)?([+-])(\d{2}):?(\d{2}))$/i.exec(s);
  let day: Date;
  if (zone) {
    const offsetMin = zone[1] ? 0 : (zone[2] === '-' ? -1 : 1) * (Number(zone[3]) * 60 + Number(zone[4]));
    const wall = new Date(d.getTime() + offsetMin * 60_000);
    day = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate()));
  } else {
    day = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  }
  // The engine rolls an impossible day over in every other form too ("2026/02/30", "2026.02.30",
  // "02/30/2026 10:00", "2/30/26", "Feb 30, 2026", "31-Apr-26" all become a day in the next
  // month): the day read must be the day written, or the date is refused.
  const written = writtenDayParts(s);
  if (written) {
    if (written.y !== undefined && day.getUTCFullYear() !== written.y) return new Date(NaN);
    if (day.getUTCMonth() + 1 !== written.m || day.getUTCDate() !== written.d) return new Date(NaN);
  }
  return day;
}

/**
 * True when a written date carries its year: four digits anywhere ("2026-01-31", "Jan 31, 2026",
 * "31 Jan 2026"), or the two-digit year of "1/31/26", "31-Jan-26" or "Jan 31, 26".
 */
function writesYear(s: string): boolean {
  if (/(^|[^\d])\d{4}(?!\d)/.test(s)) return true;
  if (/^\d{1,2}[/.\-\s]+\d{1,2}[/.\-\s]+\d{2}(?!\d)/.test(s)) return true;
  if (/^(?:[a-z]+\.?,?\s+)?\d{1,2}[\s\-/.]+[a-z]{3,}\.?[\s\-/.,]+'?\d{2}(?!\d)/i.test(s)) return true;
  return /^(?:[a-z]+\.?,?\s+)?[a-z]{3,}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+'?\d{2}(?!\d)/i.test(s);
}

const MONTH_PREFIXES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Month and day (and a 4-digit year when it leads) as written at the start of a date the engine
 * reads: "2026/02/30", "2026.2.30", "02/30/2026", "2-30-26", "Feb 30, 2026", "Mon Feb 30 2026",
 * "30 Feb 2026", "Tue, 30 Feb 2026 10:00:00 GMT", "30-Feb-26". Null for a shape it does not know
 * (then nothing is compared).
 */
function writtenDayParts(s: string): { y?: number; m: number; d: number } | null {
  const ymd = /^(\d{4})[/.\-\s]+(\d{1,2})[/.\-\s]+(\d{1,2})(?!\d)/.exec(s);
  if (ymd) return { y: Number(ymd[1]), m: Number(ymd[2]), d: Number(ymd[3]) };
  const mdy = /^(\d{1,2})[/.\-\s]+(\d{1,2})[/.\-\s]+(\d{2}|\d{4})(?!\d)/.exec(s);
  if (mdy) return { m: Number(mdy[1]), d: Number(mdy[2]) };
  const monthOf = (word: string) => MONTH_PREFIXES.indexOf(word.slice(0, 3).toLowerCase()) + 1;
  const named = /^(?:[a-z]+\.?,?\s+)?([a-z]{3,})\.?\s+(\d{1,2})(?!\d)/i.exec(s);
  if (named && monthOf(named[1]) > 0) return { m: monthOf(named[1]), d: Number(named[2]) };
  const dayFirst = /^(?:[a-z]+\.?,?\s+)?(\d{1,2})[\s\-/.]+([a-z]{3,})\.?(?![a-z])/i.exec(s);
  if (dayFirst && monthOf(dayFirst[2]) > 0) return { m: monthOf(dayFirst[2]), d: Number(dayFirst[1]) };
  return null;
}

/**
 * For a date column of numeric a/b/yyyy (or a-b-yyyy, a.b.yyyy) values: 'DD/MM/YYYY' when some
 * first part is over 12, 'MM/DD/YYYY' otherwise (some second part over 12, or undecidable: the US
 * reading, as before), null when the column is not of that shape or mixes both orders.
 */
export function detectNumericDateOrder(values: string[]): string | null {
  const re = /^(\d{1,2})([/.\-])(\d{1,2})\2(\d{4}|\d{2})$/;
  const parsed = values.filter(Boolean).map((v) => re.exec(v));
  if (parsed.length === 0 || parsed.some((m) => !m)) return null;
  const sep = parsed[0]![2];
  const yr = parsed.some((m) => m![4].length === 4) ? 'YYYY' : 'YY';
  const dayFirst = parsed.some((m) => Number(m![1]) > 12);
  const monthFirst = parsed.some((m) => Number(m![3]) > 12);
  if (dayFirst && monthFirst) return null; // inconsistent column: each row is checked on its own
  if (dayFirst) return `DD${sep}MM${sep}${yr}`;
  if (monthFirst) return `MM${sep}DD${sep}${yr}`;
  // Undecidable from the column (every day 12 or under): the US reading, as before. A day-first
  // file like that needs the date format chosen on the import screen.
  return `MM${sep}DD${sep}${yr}`;
}

/** Drop the first `skipRows` physical lines (bank-export preamble before the header). */
function applySkipRows(content: string, skipRows?: number): string {
  if (!skipRows || skipRows <= 0) return content;
  return content.split(/\r?\n/).slice(skipRows).join('\n');
}

export function parseCSV(content: string, mapping: CsvMapping): ParsedTransaction[] {
  const result = Papa.parse<Record<string, string>>(applySkipRows(content, mapping.skipRows), {
    header: true,
    // A row of only commas / spaces (Excel leaves ",,," rows at the end) is dropped below.
    skipEmptyLines: true,
    transformHeader: (h) => h.trim(),
  });

  if (result.errors.length) {
    // Non-fatal parse warnings — log but continue.
  }

  // "Auto-detect" with numeric day/month dates (03/04/2026): decide day-first or month-first from
  // the WHOLE column. Read one cell at a time, a day-first file whose days are all 12 or under was
  // imported with month and day swapped, without a word.
  const userFormat = mapping.dateFormat;
  if (!mapping.dateFormat) {
    const autoFormat = detectNumericDateOrder(
      result.data.map((row) => {
        const key = mapping.dateCol;
        const v = typeof key === 'number' ? Object.values(row)[key] : row[key];
        return String(v ?? '').trim();
      }),
    );
    if (autoFormat) mapping = { ...mapping, dateFormat: autoFormat };
  }

  // Rows that carry no transaction are skipped instead of refusing the whole file: one whose date
  // and amount cells are all blank, and a trailer whose date cell is a summary label ("Total",
  // "Ending balance") or holds no digits and no amount. A row with an amount and no date, or with
  // an amount and a date cell that isn't a date ("not-a-date"), is still refused.
  const TRAILER_LABEL = /^(grand\s+)?(total|totals|subtotal|summary|(beginning|ending|opening|closing|available|ledger|current)\s+balance|balance)\b/i;
  const cellOf = (row: Record<string, string>, key: string | number | undefined): string => {
    if (key === undefined) return '';
    const v = typeof key === 'number' ? Object.values(row)[key] : row[key];
    return String(v ?? '').trim();
  };
  const hasAmount = (row: Record<string, string>) =>
    [mapping.amountCol, mapping.debitCol, mapping.creditCol].some((k) => cellOf(row, k) !== '');
  const rows = result.data.filter((row) => {
    const dateCell = cellOf(row, mapping.dateCol);
    if (!dateCell && !hasAmount(row)) return false;
    if (dateCell && !/\d/.test(dateCell) && (TRAILER_LABEL.test(dateCell) || !hasAmount(row))) return false;
    return true;
  });

  return rows.map((row, i) => {
    // The cell as read (earlier versions used it as is).
    const rawCol = (key: string | number): string => {
      if (typeof key === 'number') {
        const vals = Object.values(row);
        return vals[key]?.trim() ?? '';
      }
      return (row[key] ?? row[key.toString()] ?? '').trim();
    };
    // csvUnsafeText: a CSV written by our own exports prefixes formula-like cells with "'".
    const col = (key: string | number): string => csvUnsafeText(rawCol(key));

    // Date — honor the caller's declared dateFormat so ambiguous values like "03/04/2024"
    // are not silently misread by the engine's locale-dependent Date parser.
    const rawDate = col(mapping.dateCol);
    if (!rawDate) throw new ServiceError('VALIDATION', `CSV row ${i + 1}: missing date value.`);
    // An impossible day ("02/30/2026") is refused (parseWithFormat / parseLooseDate): the engine
    // rolled it over to March 2.
    const date = mapping.dateFormat ? parseWithFormat(rawDate, mapping.dateFormat) : parseLooseDate(rawDate);
    if (isNaN(date.getTime())) {
      throw new ServiceError('VALIDATION', `CSV row ${i + 1}: cannot parse date "${rawDate}".`);
    }

    // Amount: prefer separate debit/credit columns if specified.
    // Amounts through readBankAmount (decimal, never parseFloat): an unreadable cell refuses the
    // file with its row number instead of staging NaN.
    const money = (raw: string): string | null => {
      const v = readBankAmount(raw, { decimalSeparator: mapping.decimalSeparator });
      if (v === 'bad') throw new ServiceError('VALIDATION', `CSV row ${i + 1}: "${raw}" is not an amount.`);
      return v;
    };
    let amount: string;
    if (mapping.debitCol !== undefined && mapping.creditCol !== undefined) {
      // The column says the direction: Credit = money coming IN (positive), Debit = money going
      // OUT (negative) — also when the bank prints the debit signed ("-25.00") or bracketed.
      const debitCell = money(col(mapping.debitCol));
      const creditCell = money(col(mapping.creditCol));
      // A placeholder ("-", "N/A") is a blank cell, but a row needs a debit or a credit: one
      // with neither is refused like a blank Amount cell, never staged as 0.00.
      if (debitCell === null && creditCell === null) {
        throw new ServiceError('VALIDATION', `CSV row ${i + 1}: missing amount value (no debit or credit).`);
      }
      const debit = Money.abs(debitCell ?? 0);
      const credit = Money.abs(creditCell ?? 0);
      amount = toAmountString(credit.minus(debit));
    } else {
      const rawAmt = col(mapping.amountCol);
      const v = money(rawAmt);
      if (v === null) {
        throw new ServiceError('VALIDATION', rawAmt ? `CSV row ${i + 1}: "${rawAmt}" is not an amount.` : `CSV row ${i + 1}: missing amount value.`);
      }
      amount = v;
    }

    // Sign flip — for banks that export withdrawals as positive numbers.
    if (mapping.flipSign) {
      amount = toAmountString(Money.neg(amount));
    }

    // Description, with the optional check number and memo columns folded in.
    const baseDescription = col(mapping.descriptionCol) || 'Imported transaction';
    const checkNo = mapping.checkNumberCol !== undefined ? col(mapping.checkNumberCol) : '';
    const memo = mapping.memoCol !== undefined ? col(mapping.memoCol) : '';
    const description = [checkNo ? `Check #${checkNo}` : '', baseDescription, memo && memo !== baseDescription ? memo : '']
      .filter(Boolean)
      .join(' — ');
    const payee = mapping.payeeCol !== undefined ? col(mapping.payeeCol) || undefined : undefined;

    // Optional fitId
    const fitId =
      mapping.fitIdCol !== undefined
        ? col(mapping.fitIdCol) || undefined
        : undefined;

    // Earlier versions stored a format-less date as the engine parsed it (local midnight), and the
    // description / fitId cells with the formula-guard apostrophe still on.
    // Keyed to the format the PERSON chose: an auto-detected format keeps the legacy form too.
    const legacyDate = userFormat ? undefined : legacyIfDifferent(date, new Date(rawDate));
    const rawDescription = rawCol(mapping.descriptionCol) || 'Imported transaction';
    // Only plain description mappings existed before; folded columns have no legacy form.
    const folded = Boolean(checkNo || (memo && memo !== baseDescription));
    const legacyDescription = !folded && rawDescription !== description ? rawDescription : undefined;
    const rawFitId = mapping.fitIdCol !== undefined ? rawCol(mapping.fitIdCol) || undefined : undefined;
    const legacyFitId = rawFitId !== fitId ? rawFitId : undefined;

    return {
      fitId,
      date,
      description,
      amount,
      ...(payee ? { payee } : {}),
      ...(checkNo ? { checkNumber: checkNo.slice(0, 50) } : {}),
      ...(legacyDate ? { legacyDate } : {}),
      ...(legacyDescription !== undefined ? { legacyDescription } : {}),
      ...(legacyFitId !== undefined ? { legacyFitId } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// CSV preview (mapper UI support) — parse WITHOUT committing anything
// ---------------------------------------------------------------------------

export interface CsvPreviewRow {
  /** ISO date string of the parsed transaction date. */
  date: string;
  description: string;
  amount: string;
  fitId?: string;
}

export interface CsvPreviewResult {
  /** Header names detected after skipRows are applied (for column dropdowns). */
  headers: string[];
  /** Up to `limit` parsed rows. Empty when `error` is set. */
  rows: CsvPreviewRow[];
  /** Total rows the full parse produced (0 when `error` is set). */
  totalParsed: number;
  /** Parse/mapping error message, or null when the mapping parses cleanly. */
  error: string | null;
}

/**
 * Dry-run a CSV mapping: returns the detected headers plus the first `limit`
 * parsed rows. Never throws for mapping/parse problems — they come back in
 * `error` so the UI can keep the headers visible for re-mapping.
 */
export function previewCSV(content: string, mapping: CsvMapping, limit = 10): CsvPreviewResult {
  // Headers are detected independently of the field mapping, so a wrong
  // mapping still yields the header list the user needs to fix it.
  const head = Papa.parse<Record<string, string>>(applySkipRows(content, mapping.skipRows), {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim(),
  });
  const headers =
    head.meta?.fields?.map((f) => f.trim()).filter(Boolean) ??
    (head.data[0] ? Object.keys(head.data[0]) : []);

  try {
    const parsed = parseCSV(content, mapping);
    return {
      headers,
      rows: parsed.slice(0, Math.max(0, limit)).map((t) => ({
        date: t.date.toISOString(),
        description: t.description,
        amount: t.amount,
        ...(t.fitId ? { fitId: t.fitId } : {}),
      })),
      totalParsed: parsed.length,
      error: null,
    };
  } catch (err) {
    return {
      headers,
      rows: [],
      totalParsed: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Hash-based fitId fallback for CSV rows that lack an explicit fitId
// ---------------------------------------------------------------------------

/**
 * Derive a stable dedup key for a parsed transaction when the source file
 * doesn't provide a financial-institution transaction ID (fitId).
 *
 * The hash is a short SHA-256 prefix over "date|description|amount", which is
 * stable across repeated CSV re-imports of the same file and virtually
 * collision-free for the transaction volumes a small-business sees.
 *
 * We prefix it with "csv-hash:" so it cannot collide with a real OFX FITID.
 */
function hashFitId(
  txn: { date: Date; description: string; amount: string },
  occurrence = 0,
): string {
  // The occurrence index disambiguates legitimately-repeated identical lines within one file
  // (e.g. two $5.00 coffees on the same day), so they are not collapsed into a single key and
  // a re-import still round-trips each occurrence to its own prior row.
  const raw = `${txn.date.toISOString()}|${txn.description}|${txn.amount}|${occurrence}`;
  return 'csv-hash:' + createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

// ---------------------------------------------------------------------------
// Import orchestrator
// ---------------------------------------------------------------------------

/** One reviewed statement row (fileType 'rows'). Positive = money into the account. */
export interface ImportRowInput {
  /** YYYY-MM-DD */
  date: string;
  description: string;
  amount: string;
  payee?: string | null;
}

/** Rows a person reviewed (statement PDF / scan) → the same shape every parser returns. */
export function parseRows(rows: ImportRowInput[]): ParsedTransaction[] {
  if (!Array.isArray(rows) || rows.length === 0) throw validation('There are no rows to import.');
  if (rows.length > 5000) throw validation('Import at most 5,000 rows at a time.');
  return rows.map((r, i) => {
    if (!r || typeof r !== 'object') throw validation(`Row ${i + 1} is not a statement row.`);
    const date = parseLooseDate(String(r?.date ?? ''));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r?.date ?? '')) || isNaN(date.getTime())) {
      throw validation(`Row ${i + 1}: the date must be a real day written like 2026-01-31 ("${String(r?.date ?? '')}" is not).`);
    }
    // Never decimal.js directly: it reads "NaN" / "Infinity", which would be staged as such.
    const amount = readBankAmount(r.amount);
    if (amount === null || amount === 'bad') throw validation(`Row ${i + 1}: "${String(r.amount ?? '')}" is not an amount.`);
    if (Money.isZero(amount)) throw validation(`Row ${i + 1}: the amount is zero.`);
    const description = String(r.description ?? '').trim().slice(0, 500) || 'Statement transaction';
    const payee = typeof r.payee === 'string' && r.payee.trim() ? r.payee.trim().slice(0, 255) : undefined;
    return { date, description, amount, ...(payee ? { payee } : {}) };
  });
}

// ---------------------------------------------------------------------------
// OFX / QBO / QFX / QIF Web Connect preview (dry run without writing anything)
// ---------------------------------------------------------------------------

export interface OFXStatementPreview {
  index: number;
  kind: 'bank' | 'credit_card';
  acctIdMasked: string | null;
  acctType: string | null;
  currency: string | null;
  fiOrg: string | null;
  dtStart: string | null;
  dtEnd: string | null;
  ledgerBalance: string | null;
  ledgerBalanceDate: string | null;
  availableBalance: string | null;
  availableBalanceDate: string | null;
  transactionCount: number;
  suggestedBankAccountId: string | null;
}

export interface OFXPreviewSampleRow {
  date: string;
  description: string;
  payee?: string;
  amount: string;
  checkNumber?: string;
  trnType?: string;
  isDuplicate: boolean;
}

export interface OFXPreviewResult {
  fileType: 'ofx' | 'qfx' | 'qbo' | 'qif';
  statements: OFXStatementPreview[];
  selectedStatementIndex: number;
  suggestedBankAccountId: string | null;
  parsedCount: number;
  duplicateCount: number;
  newCount: number;
  dateMin: string | null;
  dateMax: string | null;
  suggestedFlipSign: boolean;
  warnings: string[];
  sampleRows: OFXPreviewSampleRow[];
}

function matchBankAccountForAcctId(
  acctId: string | null,
  linked: Array<{ id: string; accountNumber: string }>,
): string | null {
  const got = digitsOf(acctId);
  if (!got) return null;
  const exact = linked.filter((b) => digitsOf(b.accountNumber) === got);
  if (exact.length === 1) return exact[0].id;
  if (got.length >= 4) {
    const last4 = linked.filter((b) => {
      const d = digitsOf(b.accountNumber);
      return d.length >= 4 && d.slice(-4) === got.slice(-4);
    });
    if (last4.length === 1) return last4[0].id;
  }
  return null;
}

/**
 * Dry-run preview of a Web Connect (.qbo / .ofx / .qfx) or .qif bank file.
 * Detects accounts, balances, date range, duplicates against the selected/matched bank account,
 * bank-vs-credit-card mismatches, and flipped credit-card sign polarity.
 */
export async function previewOFX(
  ctx: ServiceContext,
  input: {
    fileType: 'ofx' | 'qfx' | 'qbo' | 'qif';
    content: string;
    bankAccountId?: string;
    statementIndex?: number;
    flipSign?: boolean;
    limit?: number;
  },
): Promise<OFXPreviewResult> {
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 25);
  const linked = await ctx.db
    .select({
      id: bankAccounts.id,
      bankName: bankAccounts.bankName,
      accountNumber: bankAccounts.accountNumber,
      glAccountId: bankAccounts.accountId,
      glType: accounts.type,
      glSubtype: accounts.subtype,
    })
    .from(bankAccounts)
    .innerJoin(accounts, eq(accounts.id, bankAccounts.accountId))
    .where(eq(bankAccounts.companyId, ctx.companyId));

  const warnings: string[] = [];
  let statementsOut: OFXStatementPreview[] = [];
  let selectedIdx = 0;
  let parsed: ParsedTransaction[] = [];
  let selectedStmt: ParsedOFXStatement | null = null;
  let suggestedBankAccountId: string | null = null;

  if (input.fileType === 'qif') {
    parsed = parseQIF(input.content, { flipSign: input.flipSign });
    const dates = parsed.map((t) => t.date.toISOString().slice(0, 10)).sort();
    statementsOut = [
      {
        index: 0,
        kind: /^\s*!type:ccard/im.test(input.content) ? 'credit_card' : 'bank',
        acctIdMasked: null,
        acctType: /^\s*!type:ccard/im.test(input.content) ? 'CREDITCARD' : 'BANK',
        currency: null,
        fiOrg: null,
        dtStart: dates[0] ?? null,
        dtEnd: dates[dates.length - 1] ?? null,
        ledgerBalance: null,
        ledgerBalanceDate: null,
        availableBalance: null,
        availableBalanceDate: null,
        transactionCount: parsed.length,
        suggestedBankAccountId: null,
      },
    ];
  } else {
    const { statements } = parseOFXDocument(input.content);
    statementsOut = statements.map((st) => ({
      index: st.index,
      kind: st.kind,
      acctIdMasked: maskAcctId(st.acctId),
      acctType: st.acctType,
      currency: st.currency,
      fiOrg: st.fiOrg,
      dtStart: st.dtStart,
      dtEnd: st.dtEnd,
      ledgerBalance: st.ledgerBalance,
      ledgerBalanceDate: st.ledgerBalanceDate,
      availableBalance: st.availableBalance,
      availableBalanceDate: st.availableBalanceDate,
      transactionCount: many(st.tranList?.STMTTRN).length,
      suggestedBankAccountId: matchBankAccountForAcctId(st.acctId, linked),
    }));

    if (statements.length > 0) {
      if (input.statementIndex !== undefined && input.statementIndex >= 0 && input.statementIndex < statements.length) {
        selectedIdx = input.statementIndex;
      } else if (input.bankAccountId) {
        const curAcct = linked.find((b) => b.id === input.bankAccountId);
        const want = digitsOf(curAcct?.accountNumber);
        const byAcct = want
          ? statements.findIndex((st) => {
              const d = digitsOf(st.acctId);
              return d === want || (want.length >= 4 && d.length >= 4 && d.slice(-4) === want.slice(-4));
            })
          : -1;
        selectedIdx = byAcct >= 0 ? byAcct : 0;
      }
      selectedStmt = statements[selectedIdx];
      suggestedBankAccountId = statementsOut[selectedIdx].suggestedBankAccountId;
      parsed = parseOFXStatementTxns(selectedStmt, input.flipSign);
    }
  }

  // Account mismatch & polarity checks against the chosen (or suggested) bank account.
  const targetBankId = input.bankAccountId || suggestedBankAccountId || null;
  const targetAcct = targetBankId ? linked.find((b) => b.id === targetBankId) : undefined;
  const isTargetLiability = targetAcct ? targetAcct.glType === 'liability' || targetAcct.glSubtype === 'credit_card' : false;

  if (selectedStmt && targetAcct) {
    const want = digitsOf(targetAcct.accountNumber);
    const got = digitsOf(selectedStmt.acctId);
    if (want.length >= 4 && got.length >= 4 && got !== want && got.slice(-4) !== want.slice(-4)) {
      warnings.push(
        `Account number mismatch: this file is for account ••••${got.slice(-4)}, while "${targetAcct.bankName}" is set to ••••${want.slice(-4)}.`,
      );
    }
    if (selectedStmt.kind === 'credit_card' && !isTargetLiability) {
      warnings.push(
        `This file is a Credit Card statement, but "${targetAcct.bankName}" is linked to a bank/asset GL account.`,
      );
    } else if (selectedStmt.kind === 'bank' && isTargetLiability) {
      warnings.push(
        `This file is a Bank statement (${selectedStmt.acctType ?? 'CHECKING'}), but "${targetAcct.bankName}" is linked to a liability/credit card GL account.`,
      );
    }
    if (selectedStmt.currency) {
      const home = await listBaseCode(ctx);
      if (home) {
        const acctCurrency = (await foreignCurrencyOfAccount(ctx, targetAcct.glAccountId)) ?? home;
        if (selectedStmt.currency !== acctCurrency) {
          warnings.push(
            `Currency mismatch: file is in ${selectedStmt.currency}, but "${targetAcct.bankName}" is in ${acctCurrency}.`,
          );
        }
      }
    }
  }

  // Credit-card polarity detection: standard OFX encodes card purchases as negative and payments
  // as positive. Some issuers (e.g. Amex CSV/QBO variants) export purchases as positive.
  let suggestedFlipSign = false;
  const effectiveCard = selectedStmt?.kind === 'credit_card' || statementsOut[selectedIdx]?.kind === 'credit_card' || isTargetLiability;
  if (effectiveCard && parsed.length >= 3 && !input.flipSign) {
    const posCount = parsed.filter((t) => Money.gt(t.amount, 0)).length;
    const negCount = parsed.filter((t) => Money.lt(t.amount, 0)).length;
    if (posCount > negCount * 2 && posCount >= 3) {
      suggestedFlipSign = true;
      warnings.push(
        `Most transactions (${posCount} of ${parsed.length}) are positive. Credit card purchases should be negative — enable "Flip sign" if purchases are shown as positive numbers.`,
      );
    }
  }

  // Compute duplicate counts against existing staged transactions for targetBankId.
  const existingFitIds = new Set<string>();
  if (targetBankId) {
    const existing = await ctx.db
      .select({ fitId: bankTransactions.fitId })
      .from(bankTransactions)
      .where(and(eq(bankTransactions.companyId, ctx.companyId), eq(bankTransactions.bankAccountId, targetBankId)));
    for (const r of existing) if (r.fitId) existingFitIds.add(r.fitId);
  }

  const tupleCounts = new Map<string, number>();
  const legacyTupleCounts = new Map<string, number>();
  const seenInBatch = new Set<string>();
  let duplicateCount = 0;
  const sampleRows: OFXPreviewSampleRow[] = [];

  for (const txn of parsed) {
    let fitId = txn.fitId ? txn.fitId.slice(0, 255) : undefined;
    let legacyKey: string | undefined;
    if (!fitId) {
      const key = `${txn.date.toISOString()}|${txn.description}|${txn.amount}`;
      const n = tupleCounts.get(key) ?? 0;
      tupleCounts.set(key, n + 1);
      fitId = hashFitId(txn, n);
      const old = {
        date: txn.legacyDate ?? txn.date,
        description: txn.legacyDescription ?? txn.description,
        amount: txn.amount,
      };
      const lkey = `${old.date.toISOString()}|${old.description}|${old.amount}`;
      const ln = legacyTupleCounts.get(lkey) ?? 0;
      legacyTupleCounts.set(lkey, ln + 1);
      if (txn.legacyDate || txn.legacyDescription !== undefined) {
        legacyKey = hashFitId(old, ln);
      }
    } else if (txn.legacyFitId) {
      legacyKey = txn.legacyFitId.slice(0, 255);
    }
    const isDuplicate =
      existingFitIds.has(fitId) ||
      seenInBatch.has(fitId) ||
      Boolean(legacyKey && existingFitIds.has(legacyKey));
    if (isDuplicate) duplicateCount += 1;
    else seenInBatch.add(fitId);

    if (sampleRows.length < limit) {
      sampleRows.push({
        date: txn.date.toISOString().slice(0, 10),
        description: txn.description,
        ...(txn.payee ? { payee: txn.payee } : {}),
        amount: txn.amount,
        ...(txn.checkNumber ? { checkNumber: txn.checkNumber } : {}),
        ...(txn.trnType ? { trnType: txn.trnType } : {}),
        isDuplicate,
      });
    }
  }

  const dates = parsed.map((t) => t.date.toISOString().slice(0, 10)).sort();
  return {
    fileType: input.fileType,
    statements: statementsOut,
    selectedStatementIndex: selectedIdx,
    suggestedBankAccountId,
    parsedCount: parsed.length,
    duplicateCount,
    newCount: parsed.length - duplicateCount,
    dateMin: dates[0] ?? selectedStmt?.dtStart ?? null,
    dateMax: dates[dates.length - 1] ?? selectedStmt?.dtEnd ?? null,
    suggestedFlipSign,
    warnings,
    sampleRows,
  };
}

export interface ImportTransactionsInput {
  bankAccountId: string;
  /** 'ofx', 'qfx', and 'qbo' are treated identically (same parser); 'qif' is Quicken Interchange Format; 'rows' takes `rows`. */
  fileType: FileType;
  content: string;
  /** fileType 'rows': the reviewed rows. */
  rows?: ImportRowInput[];
  /** fileType 'rows' from a statement: how it tied out (recorded in the audit trail). */
  statementCheck?: { tieOut: { ok: boolean; difference: string | null }; acknowledgedDifference: boolean };
  csvMapping?: CsvMapping;
  /** Optional filename for audit purposes. */
  filename?: string;
  /** Leave every line for review even when auto-posting is on (tests, scripted loads). */
  skipAutoPost?: boolean;
  /** Flip the sign of every amount (useful for credit card QBO/QIF exports with inverted polarity). */
  flipSign?: boolean;
  /** Explicit 0-based statement index in a multi-account OFX/QBO Web Connect file. */
  statementIndex?: number;
  /** Explicit override to import even when the file's ACCTID disagrees with the bank account's number. */
  allowAccountMismatch?: boolean;
}

/**
 * Full import pipeline:
 *  1. Validate bankAccountId belongs to company.
 *  2. Create a fileImports row (status = processing).
 *  3. Parse the file content.
 *  4. Dedupe: skip any fitId already present in bank_transactions for this account.
 *  5. Insert new rows into bank_transactions (matched = false).
 *  6. Apply categorization rules to set suggestedAccountId.
 *  7. Update fileImports with final counts and status = completed (or failed).
 *  8. Return ImportSummary.
 */
export async function importTransactions(
  ctx: ServiceContext,
  input: ImportTransactionsInput,
): Promise<ImportSummary> {
  // 1. Verify the bank account belongs to this company.
  const [bankAccount] = await ctx.db
    .select({ id: bankAccounts.id, glAccountId: bankAccounts.accountId, accountNumber: bankAccounts.accountNumber })
    .from(bankAccounts)
    .where(
      and(eq(bankAccounts.id, input.bankAccountId), eq(bankAccounts.companyId, ctx.companyId)),
    );
  if (!bankAccount) throw notFound('Bank account');

  // p1 fx: amounts are staged in the account's own currency. A bank file that declares another
  // currency (OFX <CURDEF>) belongs to a different account — refuse it before anything is written.
  if (input.fileType === 'ofx' || input.fileType === 'qfx' || input.fileType === 'qbo') {
    const fileCurrency = parseOFXCurrency(input.content, bankAccount.accountNumber, input.statementIndex);
    // review5 fx: checked once the currency list has its home currency row. Without one the home
    // code may be only the USD default of a file that never set up currencies (homeCode would
    // say USD), and a Canadian bank's CAD statement must still import into its untagged account.
    const home = await listBaseCode(ctx);
    if (fileCurrency && home) {
      const acctCurrency = (await foreignCurrencyOfAccount(ctx, bankAccount.glAccountId)) ?? home;
      if (fileCurrency !== acctCurrency) {
        throw validation(
          `This file is a ${fileCurrency} statement, but the account is in ${acctCurrency}. Import it into a ${fileCurrency} account instead.`,
        );
      }
    }
  }

  // Map fileType enum for the fileImports row. 'qfx' and 'qif' share the 'ofx' enum bucket because
  // file_type is a legacy Postgres enum ('ofx' | 'qbo' | 'csv').
  const fileTypeForDb =
    input.fileType === 'csv' || input.fileType === 'rows' ? 'csv' : input.fileType === 'qbo' ? 'qbo' : 'ofx';

  // 2. Create fileImports row (records target bankAccountId so Import History knows it even on 0-row/failed imports).
  const [importRow] = await ctx.db
    .insert(fileImports)
    .values({
      companyId: ctx.companyId,
      bankAccountId: input.bankAccountId,
      // file_imports.filename is varchar(255): keep the end (the extension) of a longer name.
      filename: (() => {
        const name = (typeof input.filename === 'string' && input.filename.trim()) || `import.${input.fileType}`;
        return name.length > 255 ? `…${name.slice(-254)}` : name;
      })(),
      fileType: fileTypeForDb as never,
      status: 'processing',
      uploadedBy: ctx.userId ?? ctx.agent?.onBehalfOf ?? '00000000-0000-0000-0000-000000000000',
    })
    .returning();

  let parsed: ParsedTransaction[] = [];
  let parseError: string | null = null;
  let capturedStmt: ParsedOFXStatement | null = null;

  // 3. Parse.
  try {
    if (input.fileType === 'csv') {
      if (!input.csvMapping) {
        throw validation('csvMapping is required for CSV imports.');
      }
      parsed = parseCSV(input.content, input.csvMapping);
    } else if (input.fileType === 'rows') {
      parsed = parseRows(input.rows ?? []);
    } else if (input.fileType === 'qif') {
      parsed = parseQIF(input.content, { flipSign: input.flipSign });
    } else {
      // ofx, qfx, and qbo use the same parser; capture LEDGERBAL / AVAILBAL metadata too.
      const { statements } = parseOFXDocument(input.content);
      capturedStmt = pickStatement(statements, bankAccount.accountNumber, input.statementIndex, {
        allowAccountMismatch: input.allowAccountMismatch,
      });
      parsed = parseOFXStatementTxns(capturedStmt, input.flipSign);
    }
  } catch (err) {
    parseError = err instanceof Error ? err.message : String(err);
  }

  // If parsing failed entirely, mark the import as failed and bail.
  if (parseError) {
    await ctx.db
      .update(fileImports)
      .set({ status: 'failed', errorLog: [{ line: 0, error: parseError }], completedAt: new Date() })
      .where(eq(fileImports.id, importRow.id));
    throw new ServiceError('VALIDATION', `Failed to parse import file: ${parseError}`);
  }

  // 4a. Apply hash-based fitId fallback for CSV rows that have no fitId.
  //     This ensures re-importing the same CSV doesn't create duplicate rows.
  //     Rows staged by earlier versions were keyed with what those versions read: the date they
  //     stored (OFX time of day, format-less CSV dates at local midnight) and the description /
  //     fitId cell with the formula-guard apostrophe still on. The same line's legacy key counts
  //     as a duplicate too, so re-importing an old file adds nothing. Legacy occurrence numbers
  //     are counted over every row's legacy tuple, exactly as those versions counted them.
  // fit_id is varchar(255): compare and store the same (shortened) key, so a re-import dedupes.
  for (const t of parsed) if (t.fitId && t.fitId.length > 255) t.fitId = t.fitId.slice(0, 255);
  const tupleCounts = new Map<string, number>();
  const legacyTupleCounts = new Map<string, number>();
  const legacyKeys = new Map<ParsedTransaction, string>();
  for (const txn of parsed) {
    if (!txn.fitId) {
      const key = `${txn.date.toISOString()}|${txn.description}|${txn.amount}`;
      const n = tupleCounts.get(key) ?? 0;
      tupleCounts.set(key, n + 1);
      const old = {
        date: txn.legacyDate ?? txn.date,
        description: txn.legacyDescription ?? txn.description,
        amount: txn.amount,
      };
      const lkey = `${old.date.toISOString()}|${old.description}|${old.amount}`;
      const ln = legacyTupleCounts.get(lkey) ?? 0;
      legacyTupleCounts.set(lkey, ln + 1);
      if (txn.legacyDate || txn.legacyDescription !== undefined) legacyKeys.set(txn, hashFitId(old, ln));
      txn.fitId = hashFitId(txn, n);
    } else if (txn.legacyFitId) {
      legacyKeys.set(txn, txn.legacyFitId.slice(0, 255));
    }
  }

  // 4b-7 run in ONE transaction with a row lock on the bank account so two concurrent imports of
  // the same file serialize their dedupe check cleanly instead of staging every line twice.
  const { importedCount, skippedDupes, errorLog } = await inTransaction(ctx, async (tx) => {
    // Serialize concurrent imports for this bank account.
    await tx.db.execute(
      sql`SELECT id FROM bank_accounts WHERE id = ${input.bankAccountId} AND company_id = ${tx.companyId} FOR UPDATE`,
    );

    // 4b. Dedupe: collect fitIds already staged for this bank account.
    const existingFitIds = new Set<string>();
    {
      const existing = await tx.db
        .select({ fitId: bankTransactions.fitId })
        .from(bankTransactions)
        .where(
          and(
            eq(bankTransactions.companyId, tx.companyId),
            eq(bankTransactions.bankAccountId, input.bankAccountId),
          ),
        );
      for (const row of existing) {
        if (row.fitId) existingFitIds.add(row.fitId);
      }
    }

    // Dedupe against both already-staged rows AND earlier rows in THIS batch, so two rows that
    // genuinely share a fitId within one file don't both insert.
    const seenInBatch = new Set<string>();
    const toInsert = parsed.filter((p) => {
      if (!p.fitId) return true;
      if (existingFitIds.has(p.fitId) || seenInBatch.has(p.fitId)) return false;
      const legacy = legacyKeys.get(p);
      if (legacy && existingFitIds.has(legacy)) return false;
      seenInBatch.add(p.fitId);
      return true;
    });
    const skippedDupes = parsed.length - toInsert.length;

    // 5. Pre-fetch active rules once for bulk application.
    const rules = await listRules(tx);

    // 6. Insert + apply rules row-by-row. Each row in its own savepoint: a row the database refuses
    // is logged and skipped without aborting the rest of the import. The log names the line by its
    // place in the file (duplicates left out above still count) and by its date, text and amount.
    const errorLog: ImportErrorRow[] = [];
    const placeInFile = new Map(parsed.map((p, i) => [p, i + 1] as const));
    let importedCount = 0;

    for (let i = 0; i < toInsert.length; i++) {
      const txn = toInsert[i];
      try {
        // Apply rules to get the suggested account and any payee override.
        const match = await matchRule(
          tx,
          { description: txn.description, payee: txn.payee, amount: txn.amount, bankAccountId: input.bankAccountId },
          rules,
        );

        await inTransaction(tx, (sp) =>
          sp.db.insert(bankTransactions).values({
            companyId: sp.companyId,
            bankAccountId: input.bankAccountId,
            fileImportId: importRow.id,
            // payee is varchar(255): a longer cell used to fail the row (logged as an error and
            // left out of the import). Keep it, shortened.
            fitId: txn.fitId ?? null,
            date: txn.date,
            description: txn.description,
            payee: (match?.setPayee ?? txn.payee)?.slice(0, 255) ?? null,
            // The bank's own payee, kept whatever a rule does to payee, so later rules can still
            // match the bank's text (lib/bankRules/core.ts checks both).
            bankPayee: txn.payee?.slice(0, 255) ?? null,
            checkNumber: txn.checkNumber?.slice(0, 50) ?? null,
            trnType: txn.trnType?.slice(0, 32) ?? null,
            amount: txn.amount,
            matched: false,
            suggestedAccountId: match?.setAccountId ?? null,
          }),
        );
        importedCount += 1;
      } catch (err) {
        errorLog.push({
          line: placeInFile.get(txn) ?? i + 1,
          date: isNaN(txn.date.getTime()) ? '' : txn.date.toISOString().slice(0, 10),
          description: txn.description,
          amount: txn.amount,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 7. Update fileImports with final counts and captured ending ledger balance.
    const ledgerBal = capturedStmt?.ledgerBalance ?? null;
    const ledgerBalDate = capturedStmt?.ledgerBalanceDate
      ? new Date(`${capturedStmt.ledgerBalanceDate}T00:00:00Z`)
      : null;
    const availBal = capturedStmt?.availableBalance ?? null;
    const availBalDate = capturedStmt?.availableBalanceDate
      ? new Date(`${capturedStmt.availableBalanceDate}T00:00:00Z`)
      : null;

    const finalStatus = errorLog.length > 0 && importedCount === 0 ? 'failed' : 'completed';
    await tx.db
      .update(fileImports)
      .set({
        status: finalStatus,
        totalTransactions: parsed.length,
        importedTransactions: importedCount,
        failedTransactions: errorLog.length,
        ledgerBalance: ledgerBal,
        ledgerBalanceDate: ledgerBalDate,
        errorLog: errorLog.length ? errorLog : null,
        completedAt: new Date(),
      })
      .where(eq(fileImports.id, importRow.id));

    // Persist the bank's latest downloaded balance on bank_accounts (when newer or not yet set).
    if (ledgerBal !== null || availBal !== null) {
      const [curBa] = await tx.db
        .select({
          lastFeedBalanceDate: bankAccounts.lastFeedBalanceDate,
          lastAvailableBalanceDate: bankAccounts.lastAvailableBalanceDate,
        })
        .from(bankAccounts)
        .where(and(eq(bankAccounts.id, input.bankAccountId), eq(bankAccounts.companyId, tx.companyId)));
      const updates: Record<string, unknown> = {};
      if (ledgerBal !== null) {
        const newer =
          !curBa?.lastFeedBalanceDate ||
          !ledgerBalDate ||
          ledgerBalDate.getTime() >= curBa.lastFeedBalanceDate.getTime();
        if (newer) {
          updates.lastFeedBalance = ledgerBal;
          updates.lastFeedBalanceDate = ledgerBalDate ?? new Date();
        }
      }
      if (availBal !== null) {
        const newer =
          !curBa?.lastAvailableBalanceDate ||
          !availBalDate ||
          availBalDate.getTime() >= curBa.lastAvailableBalanceDate.getTime();
        if (newer) {
          updates.lastAvailableBalance = availBal;
          updates.lastAvailableBalanceDate = availBalDate ?? new Date();
        }
      }
      if (Object.keys(updates).length > 0) {
        await tx.db
          .update(bankAccounts)
          .set(updates)
          .where(and(eq(bankAccounts.id, input.bankAccountId), eq(bankAccounts.companyId, tx.companyId)));
      }
    }

    // Audit trail.
    await writeAudit(tx, {
      action: 'create',
      entityType: 'file_import',
      entityId: importRow.id,
      newValues: {
        fileType: input.fileType,
        bankAccountId: input.bankAccountId,
        parsed: parsed.length,
        imported: importedCount,
        skippedDupes,
        errors: errorLog.length,
        ...(ledgerBal !== null ? { ledgerBalance: ledgerBal, ledgerBalanceDate: capturedStmt?.ledgerBalanceDate ?? null } : {}),
        ...(input.statementCheck
          ? { tiedOut: input.statementCheck.tieOut.ok, difference: input.statementCheck.tieOut.difference, acknowledgedDifference: input.statementCheck.acknowledgedDifference }
          : {}),
      },
    });
    return { importedCount, skippedDupes, errorLog };
  });
  // A bulk load: give the planner fresh statistics (PGlite has no autovacuum; best-effort).
  if (importedCount > 0) await refreshPlannerStats(ctx.db, 'bank import');

  // Auto-posting (AI & Automation, on by default for new companies): the lines the learned
  // categorizer is sure enough about are posted now, each logged and undoable. Best effort — the
  // import itself is done; the rest wait in Bank Review as usual.
  //
  // Not for an agent's import, which only stages the lines, as the agent's statement import does
  // (lib/agent/banking.ts): entering them is a separate step a person can see and approve. So an
  // agent's rolled-back preview (effects captured, lib/effects.ts) and its real run do the same
  // thing, and neither loads the AI settings, whose loading looks the saved *.ts.net AI addresses
  // up in DNS. Any other rolled-back preview skips it too, for the same reason.
  let autoPosted = 0;
  const autoPostHere = !input.skipAutoPost && !ctx.agent && currentEffectsMode() !== 'capture';
  if (importedCount > 0 && autoPostHere) {
    try {
      const { loadSettings } = await import('./aiSettings');
      if ((await loadSettings(ctx)).autoApplyEnabled) {
        const { autoApplyBankSuggestions } = await import('./aiCategorizer');
        autoPosted = (await autoApplyBankSuggestions(ctx, input.bankAccountId, { fileImportId: importRow.id })).applied.length;
      }
    } catch (err) {
      console.warn('[bank import] auto-posting after import failed:', err instanceof Error ? err.message : err);
    }
  }

  return {
    fileImportId: importRow.id,
    parsed: parsed.length,
    imported: importedCount,
    skippedDupes,
    errors: errorLog.length,
    ...(errorLog.length > 0 ? { errorRows: errorLog } : {}),
    ...(autoPosted ? { autoPosted } : {}),
    ...(capturedStmt?.ledgerBalance != null
      ? {
          ledgerBalance: capturedStmt.ledgerBalance,
          ledgerBalanceDate: capturedStmt.ledgerBalanceDate,
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Undo / rollback an unmatched bank file import
// ---------------------------------------------------------------------------

export interface UndoImportResult {
  fileImportId: string;
  filename: string;
  removedTransactions: number;
}

/**
 * Undo a bank file import: deletes all staged `bank_transactions` belonging to `fileImportId`
 * and removes the `file_imports` batch record, provided NONE of its transactions have been matched
 * or added to the books yet. If any transaction is matched/posted, refuses with CONFLICT so the
 * user unmatches them first (preserving GL integrity).
 */
export async function undoFileImport(ctx: ServiceContext, fileImportId: string): Promise<UndoImportResult> {
  return inTransaction(ctx, async (tx) => {
    const [imp] = await tx.db
      .select()
      .from(fileImports)
      .where(and(eq(fileImports.id, fileImportId), eq(fileImports.companyId, tx.companyId)));
    if (!imp) throw notFound('File import');

    const rows = await tx.db
      .select({
        id: bankTransactions.id,
        matched: bankTransactions.matched,
        bankAccountId: bankTransactions.bankAccountId,
      })
      .from(bankTransactions)
      .where(and(eq(bankTransactions.companyId, tx.companyId), eq(bankTransactions.fileImportId, fileImportId)));

    const matchedCount = rows.filter((r) => r.matched).length;
    if (matchedCount > 0) {
      throw new ServiceError(
        'CONFLICT',
        `Cannot undo "${imp.filename}": ${matchedCount} transaction${matchedCount === 1 ? ' has' : 's have'} already been matched or added to your books. Unmatch ${matchedCount === 1 ? 'it' : 'them'} in Bank Review first.`,
      );
    }

    const targetBankAccountId = imp.bankAccountId ?? rows[0]?.bankAccountId ?? null;

    if (rows.length > 0) {
      const rowIds = rows.map((r) => r.id);
      // Remove any historical ai_auto_applied rows referencing these now-unmatched lines before
      // deleting bank_transactions so the FK constraint never 500s on undo.
      await tx.db
        .delete(aiAutoApplied)
        .where(and(eq(aiAutoApplied.companyId, tx.companyId), inArray(aiAutoApplied.bankTransactionId, rowIds)));
      await tx.db
        .delete(bankTransactions)
        .where(and(eq(bankTransactions.companyId, tx.companyId), eq(bankTransactions.fileImportId, fileImportId)));
    }
    await tx.db
      .delete(fileImports)
      .where(and(eq(fileImports.id, fileImportId), eq(fileImports.companyId, tx.companyId)));

    // Recompute the account's latest feed balance from the newest remaining file_imports row (or
    // clear it if none remain) and clear available balance so an undone file never leaves stale
    // balances on Banking or Reconcile.
    if (targetBankAccountId) {
      const [newest] = await tx.db
        .select({
          ledgerBalance: fileImports.ledgerBalance,
          ledgerBalanceDate: fileImports.ledgerBalanceDate,
          completedAt: fileImports.completedAt,
          createdAt: fileImports.createdAt,
        })
        .from(fileImports)
        .where(
          and(
            eq(fileImports.companyId, tx.companyId),
            eq(fileImports.bankAccountId, targetBankAccountId),
            isNotNull(fileImports.ledgerBalance),
          ),
        )
        .orderBy(
          sql`${fileImports.ledgerBalanceDate} DESC NULLS LAST`,
          sql`${fileImports.completedAt} DESC NULLS LAST`,
          desc(fileImports.createdAt),
        )
        .limit(1);

      await tx.db
        .update(bankAccounts)
        .set({
          lastFeedBalance: newest?.ledgerBalance ?? null,
          lastFeedBalanceDate: newest ? (newest.ledgerBalanceDate ?? newest.completedAt ?? newest.createdAt) : null,
          lastAvailableBalance: null,
          lastAvailableBalanceDate: null,
        })
        .where(and(eq(bankAccounts.id, targetBankAccountId), eq(bankAccounts.companyId, tx.companyId)));
    }

    await writeAudit(tx, {
      action: 'delete',
      entityType: 'file_import',
      entityId: fileImportId,
      oldValues: {
        filename: imp.filename,
        fileType: imp.fileType,
        removedTransactions: rows.length,
      },
    });

    return {
      fileImportId,
      filename: imp.filename,
      removedTransactions: rows.length,
    };
  });
}

// ---------------------------------------------------------------------------
// Import history
// ---------------------------------------------------------------------------

/** One bank file import as Import history lists it (Banking › Import Transactions). */
export interface FileImportHistoryRow {
  id: string;
  filename: string;
  /** As stored: 'csv' (CSV, Excel and reviewed statement rows), 'qbo', or 'ofx' (OFX, QFX, QIF). */
  fileType: string;
  /**
   * completed, failed (nothing could be imported), or processing / pending: the import never
   * finished (the app stopped part way, or it is running right now).
   */
  status: 'pending' | 'processing' | 'completed' | 'failed';
  /** Transactions read from the file. */
  total: number;
  imported: number;
  /** Lines already in the feed (or twice in the file), left out. */
  duplicates: number;
  /** Lines the database refused (each in `errorRows`). */
  failed: number;
  /** Why the whole file could not be read, when it could not. */
  fileError: string | null;
  /** The refused lines: their place in the file, and date, description and amount when known. */
  errorRows: Array<{ line: number; error: string; date?: string; description?: string; amount?: string }>;
  /** Who imported it (null when the user is no longer known). */
  importedBy: string | null;
  createdAt: string;
  completedAt: string | null;
  /** Ending ledger balance captured from an OFX/QBO <LEDGERBAL>, when present. */
  ledgerBalance: string | null;
  ledgerBalanceDate: string | null;
  /** Staged rows currently matched vs still unreviewed, and whether Undo Import is allowed. */
  matchedCount: number;
  unmatchedCount: number;
  canUndo: boolean;
  /**
   * The bank account its lines went into (stored directly on file_imports or read from staged lines).
   */
  bankAccount: {
    id: string;
    bankName: string;
    accountName: string;
    glAccountType?: string;
    glAccountSubtype?: string | null;
    currency?: string | null;
  } | null;
}

/**
 * The bank files imported into this company, newest first, with what each brought in, what it
 * left out and why (file_imports, written by importTransactions). `limit` defaults to 50 (at
 * most 200).
 */
export async function listFileImports(ctx: ServiceContext, opts: { limit?: number } = {}): Promise<FileImportHistoryRow[]> {
  const asked = Number(opts.limit);
  const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, 200) : 50;
  const rows = await ctx.db
    .select({ imp: fileImports, importedBy: users.name })
    .from(fileImports)
    .leftJoin(users, eq(users.id, fileImports.uploadedBy))
    .where(eq(fileImports.companyId, ctx.companyId))
    .orderBy(desc(fileImports.createdAt), desc(fileImports.id))
    .limit(limit);
  if (rows.length === 0) return [];

  const importIds = rows.map((r) => r.imp.id);
  type AccountMeta = NonNullable<FileImportHistoryRow['bankAccount']>;
  const accountOf = new Map<string, AccountMeta>();
  const countsOf = new Map<string, { matched: number; unmatched: number }>();

  // Resolve bank accounts referenced directly on file_imports (covers 0-row / all-dupe / failed imports).
  const directBaIds = [...new Set(rows.map((r) => r.imp.bankAccountId).filter((id): id is string => Boolean(id)))];
  if (directBaIds.length > 0) {
    const baRows = await ctx.db
      .select({
        id: bankAccounts.id,
        bankName: bankAccounts.bankName,
        accountName: accounts.name,
        glAccountType: accounts.type,
        glAccountSubtype: accounts.subtype,
        currency: accounts.currency,
      })
      .from(bankAccounts)
      .innerJoin(accounts, eq(accounts.id, bankAccounts.accountId))
      .where(and(eq(bankAccounts.companyId, ctx.companyId), inArray(bankAccounts.id, directBaIds)));
    const byBaId = new Map<string, AccountMeta>(baRows.map((b) => [b.id, b]));
    for (const { imp } of rows) {
      if (imp.bankAccountId) {
        const meta = byBaId.get(imp.bankAccountId);
        if (meta) accountOf.set(imp.id, meta);
      }
    }
  }

  // Load staged bank_transactions for these imports (account fallback + matched/unmatched counts).
  const staged = await ctx.db
    .select({
      fileImportId: bankTransactions.fileImportId,
      matched: bankTransactions.matched,
      id: bankAccounts.id,
      bankName: bankAccounts.bankName,
      accountName: accounts.name,
      glAccountType: accounts.type,
      glAccountSubtype: accounts.subtype,
      currency: accounts.currency,
    })
    .from(bankTransactions)
    .innerJoin(bankAccounts, eq(bankAccounts.id, bankTransactions.bankAccountId))
    .innerJoin(accounts, eq(accounts.id, bankAccounts.accountId))
    .where(and(eq(bankTransactions.companyId, ctx.companyId), inArray(bankTransactions.fileImportId, importIds)));

  for (const s of staged) {
    if (!s.fileImportId) continue;
    if (!accountOf.has(s.fileImportId)) {
      accountOf.set(s.fileImportId, {
        id: s.id,
        bankName: s.bankName,
        accountName: s.accountName,
        glAccountType: s.glAccountType,
        glAccountSubtype: s.glAccountSubtype,
        currency: s.currency,
      });
    }
    const c = countsOf.get(s.fileImportId) ?? { matched: 0, unmatched: 0 };
    if (s.matched) c.matched += 1;
    else c.unmatched += 1;
    countsOf.set(s.fileImportId, c);
  }

  return rows.map(({ imp, importedBy }) => {
    const log = Array.isArray(imp.errorLog) ? (imp.errorLog as FileImportHistoryRow['errorRows']) : [];
    // A file that could not be read is logged as line 0 (importTransactions); lines start at 1.
    const fileError = log.find((e) => e.line === 0)?.error ?? null;
    const total = imp.totalTransactions ?? 0;
    const imported = imp.importedTransactions ?? 0;
    const failed = imp.failedTransactions ?? 0;
    const counts = countsOf.get(imp.id) ?? { matched: 0, unmatched: 0 };
    return {
      id: imp.id,
      filename: imp.filename,
      fileType: imp.fileType,
      status: imp.status,
      total,
      imported,
      duplicates: imp.status === 'completed' || imp.status === 'failed' ? Math.max(0, total - imported - failed) : 0,
      failed,
      fileError,
      errorRows: log.filter((e) => e.line !== 0),
      importedBy: importedBy ?? null,
      createdAt: imp.createdAt.toISOString(),
      completedAt: imp.completedAt ? imp.completedAt.toISOString() : null,
      ledgerBalance: imp.ledgerBalance ?? null,
      ledgerBalanceDate: imp.ledgerBalanceDate ? imp.ledgerBalanceDate.toISOString().slice(0, 10) : null,
      matchedCount: counts.matched,
      unmatchedCount: counts.unmatched,
      canUndo: counts.matched === 0 && (counts.unmatched > 0 || imp.status === 'failed'),
      bankAccount: accountOf.get(imp.id) ?? null,
    };
  });
}
