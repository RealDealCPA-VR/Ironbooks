/**
 * Bank and credit card statement text → transaction rows, plus the statement's own opening and
 * closing balances so the extraction can be TIED OUT before anything is imported.
 *
 * Pure (no I/O): lib/services/statementImport.ts gets the text from a PDF's text layer or from
 * OCR of a scan and hands it here, one entry per visual line (with x positions when the PDF had
 * them). Sign convention matches every other import: positive = money INTO the account (a deposit,
 * a card payment or credit), negative = money OUT (a check, a withdrawal, a card purchase).
 *
 * How the sign of each row is decided, most reliable first:
 *   1. an explicit marker on the amount: "-", "(1.00)", "CR" / "DR";
 *   2. the running balance column: the change from the previous row's balance (or the opening
 *      balance) — when it equals the amount, it settles the sign;
 *   3. the column the amount sits in (Withdrawals / Deposits headers, by x position);
 *   4. the section the row is in ("Deposits and Additions", "Checks Paid", "Purchases"…);
 *   5. words in the description (DEPOSIT, PAYMENT THANK YOU, INTEREST PAID…) — flagged as a guess.
 * The tie-out then checks the whole: opening + rows = closing (bank), or for a card (whose balance
 * is what you owe) opening − rows = closing. A statement that does not tie is never imported
 * silently; the review screen shows the difference.
 */

export interface StatementLine {
  text: string;
  /** Text pieces with their x position, when the source had positions (PDF text layer). */
  cells?: Array<{ x: number; str: string }>;
  /** Marker inserted between PDF pages so wrapped descriptions never bridge across pages. */
  pageBreak?: boolean;
}

export type StatementKind = 'bank' | 'card';

export interface StatementRow {
  /** YYYY-MM-DD */
  date: string;
  description: string;
  /** Signed decimal string, 2 places: + into the account, − out of it. */
  amount: string;
  /** Running balance printed on the line, when there was one. */
  balance?: string;
  checkNumber?: string;
  /** How the sign was decided (the review screen highlights 'guess' and rows the AI read). */
  signFrom: 'marker' | 'balance' | 'column' | 'section' | 'guess' | 'ai';
  /** Index of the statement line it came from. */
  line: number;
}

export interface StatementParse {
  kind: StatementKind;
  rows: StatementRow[];
  openingBalance: string | null;
  closingBalance: string | null;
  period: { start: string; end: string } | null;
  warnings: string[];
}

export interface TieOut {
  /** What the statement says the account changed by (closing − opening; for a card, opening − closing). */
  expected: string | null;
  /** Sum of the extracted rows. */
  extracted: string;
  /** expected − extracted (0.00 when it ties). */
  difference: string | null;
  ok: boolean;
}

// ---------------------------------------------------------------------------
// Money (cents as integers — no floats anywhere)
// ---------------------------------------------------------------------------

/** "1,234.56", "$1,234.56", "(12.00)", "-12.00", "12.00-", "12.00 CR" → signed cents; null if not money. */
export function parseMoney(token: string): { cents: number; marker: boolean } | null {
  let t = token.trim();
  let neg = false;
  let marker = false;
  if (/^\(.*\)$/.test(t)) {
    neg = true;
    marker = true;
    t = t.slice(1, -1).trim();
  }
  const suffix = /\s*(CR|DR|-)$/i.exec(t);
  if (suffix) {
    marker = true;
    const s = suffix[1].toUpperCase();
    if (s === 'DR' || s === '-') neg = !neg;
    t = t.slice(0, suffix.index).trim();
  }
  if (t.startsWith('-')) {
    neg = !neg;
    marker = true;
    t = t.slice(1).trim();
  } else if (t.startsWith('+')) {
    marker = true;
    t = t.slice(1).trim();
  }
  t = t.replace(/^\$\s*/, '');
  if (!/^\d{1,3}(,\d{3})*\.\d{2}$|^\d+\.\d{2}$/.test(t)) return null;
  const [whole, frac] = t.replace(/,/g, '').split('.');
  const cents = Number(whole) * 100 + Number(frac);
  if (!Number.isSafeInteger(cents)) return null;
  return { cents: neg ? -cents : cents, marker };
}

export function centsToString(c: number): string {
  const sign = c < 0 ? '-' : '';
  const a = Math.abs(c);
  return `${sign}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}

// A money token starts where a number starts (never in the middle of one), and its whole part is
// either grouped with commas or a plain run of digits: "1300.00" is 1,300.00. It used to be read
// as "300.00" (three digits at most without commas), the "1" joining the description, and a
// statement printed without commas could even tie out with every figure cut the same way.
const MONEY_SRC = String.raw`(?<![\d.,])\(?[-+]?\$?\s?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?!\d)\)?(?:\s?(?:CR|DR)\b|-(?=\s|$))?`;
const MONEY_RE = new RegExp(MONEY_SRC, 'gi');

/** Money tokens at the END of a line (amount, or amount + running balance), with their offsets. */
function trailingMoney(text: string): Array<{ token: string; index: number }> {
  const all = [...text.matchAll(MONEY_RE)].map((m) => ({ token: m[0], index: m.index ?? 0 }));
  const out: Array<{ token: string; index: number }> = [];
  let end = text.trimEnd().length;
  for (let i = all.length - 1; i >= 0 && out.length < 3; i--) {
    const m = all[i];
    const between = text.slice(m.index + m.token.length, end);
    if (between.trim() !== '') break;
    out.unshift(m);
    end = m.index;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

interface DateToken {
  month: number;
  day: number;
  year?: number;
  length: number;
}

function isCalendarDay(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** A date at the start of `s`: 2026-01-05, 01/05, 1/5/26, 01-05-2026, Jan 5, Jan 05 2026, 05 Jan 2026. */
function leadingDate(s: string, dateOrder: 'mdy' | 'dmy' = 'mdy'): DateToken | null {
  // ISO YYYY-MM-DD or YYYY/MM/DD
  let m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?=\s|$)/.exec(s);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (isCalendarDay(year, month, day)) return { month, day, year, length: m[0].length };
    return null;
  }
  m = /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2}|\d{4}))?(?=\s|$)/.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    let month: number;
    let day: number;
    if (a > 12 && b <= 12) {
      day = a;
      month = b;
    } else if (b > 12 && a <= 12) {
      month = a;
      day = b;
    } else if (dateOrder === 'dmy') {
      day = a;
      month = b;
    } else {
      month = a;
      day = b;
    }
    const year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : undefined;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    if (year !== undefined && !isCalendarDay(year, month, day)) return null;
    return { month, day, year, length: m[0].length };
  }
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?=\s|$)/.exec(s);
  if (m) {
    const month = monthNumber(m[1]);
    const day = Number(m[2]);
    const year = m[3] ? Number(m[3]) : undefined;
    if (month && day >= 1 && day <= 31 && (year === undefined || isCalendarDay(year, month, day))) {
      return { month, day, year, length: m[0].length };
    }
  }
  m = /^(\d{1,2})\s+([A-Za-z]{3,9})\.?(?:,?\s+(\d{4}))?(?=\s|$)/.exec(s);
  if (m) {
    const month = monthNumber(m[2]);
    const day = Number(m[1]);
    const year = m[3] ? Number(m[3]) : undefined;
    if (month && day >= 1 && day <= 31 && (year === undefined || isCalendarDay(year, month, day))) {
      return { month, day, year, length: m[0].length };
    }
  }
  return null;
}

/** "Jan", "Sept", "January" → 1..12; anything else → undefined. */
function monthNumber(word: string): number | undefined {
  const w = word.toLowerCase();
  const n = MONTHS[w.slice(0, 4)] ?? MONTHS[w.slice(0, 3)];
  // Only a real month word ("Janitor" is not January).
  const full = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  return n !== undefined && (w.length <= 4 || full[n - 1].startsWith(w)) ? n : undefined;
}

const FULL_DATE_RE =
  /\b(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b|\b(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})\b|\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b|\b(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b/g;

function fullDates(text: string, dateOrder: 'mdy' | 'dmy' = 'mdy'): Array<{ y: number; m: number; d: number }> {
  const out: Array<{ y: number; m: number; d: number }> = [];
  for (const g of text.matchAll(FULL_DATE_RE)) {
    if (g[1]) {
      out.push({ y: Number(g[1]), m: Number(g[2]), d: Number(g[3]) });
    } else if (g[4]) {
      const y = g[6].length === 2 ? 2000 + Number(g[6]) : Number(g[6]);
      const a = Number(g[4]);
      const b = Number(g[5]);
      const m = a > 12 ? b : b > 12 ? a : dateOrder === 'dmy' ? b : a;
      const d = a > 12 ? a : b > 12 ? b : dateOrder === 'dmy' ? a : b;
      out.push({ y, m, d });
    } else if (g[7]) {
      const mo = monthNumber(g[7]);
      if (mo) out.push({ y: Number(g[9]), m: mo, d: Number(g[8]) });
    } else if (g[10]) {
      const mo = monthNumber(g[11]);
      if (mo) out.push({ y: Number(g[12]), m: mo, d: Number(g[10]) });
    }
  }
  return out.filter((x) => x.y >= 1990 && x.y <= 2100 && isCalendarDay(x.y, x.m, x.d));
}

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// ---------------------------------------------------------------------------
// Sections and balances
// ---------------------------------------------------------------------------

type Section = 'in' | 'out' | 'checks' | 'skip' | null;

function sectionOf(lower: string, kind: StatementKind): Section | undefined {
  const t = lower.replace(/[^a-z& ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 60) return undefined;
  if (/^(daily|ending daily|daily ending) (balance|ledger)|balance summary|^summary$|account summary/.test(t)) return 'skip';
  if (/^checks? (paid|cleared)|^checks$/.test(t)) return 'checks';
  if (kind === 'card') {
    if (/^(payments?|payments? and (other )?credits|credits|other credits)\b/.test(t)) return 'in';
    if (/^(purchases?|purchases and adjustments|charges|fees( charged)?|interest( charged)?|cash advances?|transactions)\b/.test(t)) return 'out';
  }
  if (/^(deposits?|deposits? (and|&) (other )?(additions|credits)|additions|credits|other credits|electronic deposits)\b/.test(t)) return 'in';
  if (/^(withdrawals?|electronic withdrawals|other withdrawals|withdrawals? (and|&) (other )?(debits|subtractions)|debits|subtractions|atm (&|and) debit card withdrawals|card purchases|fees|service fees)\b/.test(t)) return 'out';
  return undefined;
}

const OPENING_RE =
  /\b(beginning|opening|previous|starting|prior)\s+(statement\s+)?balance\b|\bbalance\s+(brought\s+)?forward\b|\b(last|previous)\s+statement\s+balance\b|\bbalance\s+(as\s+of\s+)?last\s+statement\b/i;
const CLOSING_RE = /\b(ending|closing|new)\s+(statement\s+)?balance\b|\bbalance\s+this\s+statement\b/i;
/**
 * The column labels of an account summary table ("Beginning Balance  Deposits  Withdrawals
 * Ending Balance" with the amounts on the line below): their order says which amount is which.
 */
const SUMMARY_LABEL_RE = new RegExp(
  [
    OPENING_RE.source,
    CLOSING_RE.source,
    String.raw`\b(total\s+)?deposits?(\s+(and|&)\s+(other\s+)?(additions|credits))?\b`,
    String.raw`\b(other\s+)?(credits|additions)\b`,
    String.raw`\b(total\s+)?withdrawals?(\s+(and|&)\s+(other\s+)?(debits|subtractions))?\b`,
    String.raw`\b(debits|subtractions)\b`,
    String.raw`\bchecks(\s+paid)?\b`,
    String.raw`\b(service\s+)?(fees|charges)\b`,
    String.raw`\binterest(\s+(paid|earned))?\b`,
  ].join('|'),
  'gi',
);
const TOTAL_RE = /^\s*(total|subtotal)\b/i;

function lastMoneyCents(text: string): number | null {
  const tokens = [...text.matchAll(MONEY_RE)];
  for (let i = tokens.length - 1; i >= 0; i--) {
    const p = parseMoney(tokens[i][0]);
    if (p) return p.cents;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

const IN_WORDS = /\b(deposit|direct dep|payroll|refund|interest paid|interest earned|transfer from|xfer from|credit|reversal|payment[, ]+thank you|payment received|autopay payment|online payment)\b/i;

export function parseStatementText(
  lines: StatementLine[],
  opts: { kind: StatementKind; fallbackYear?: number; dateOrder?: 'mdy' | 'dmy' },
): StatementParse {
  const kind = opts.kind;
  const dateOrder = opts.dateOrder ?? 'mdy';
  const warnings: string[] = [];
  const texts = lines.map((l) => l.text.replace(/\s+/g, ' ').trim());

  // Statement period (dates with years near "period" / "statement" / "through" words, excluding
  // "Due Date" / "Member Since" lines). Also infers year from a single Closing/Statement Date.
  const IGNORE_PERIOD_LINE = /\b(payment\s*due|due\s*date|member\s*since|valid\s*thru|expir)/i;
  let period: StatementParse['period'] = null;
  let singleClosing: { y: number; m: number } | null = null;
  const periodLines = texts
    .filter((t) => !IGNORE_PERIOD_LINE.test(t) && /period|statement|through|closing date|cycle|from .* to /i.test(t))
    .slice(0, 12);
  const candidateLines = texts.slice(0, 60).filter((t) => !IGNORE_PERIOD_LINE.test(t));
  const pDatesFromPeriod = fullDates(periodLines.join(' '), dateOrder);
  const pDates = pDatesFromPeriod.length >= 2 ? pDatesFromPeriod : fullDates(candidateLines.join(' '), dateOrder);
  if (pDates.length >= 2) {
    const sorted = [...pDates].sort((a, b) => a.y - b.y || a.m - b.m || a.d - b.d);
    const a = sorted[0];
    const b = sorted[sorted.length - 1];
    // Support monthly, quarterly, and annual statements (up to 13 months).
    if ((b.y - a.y) * 12 + (b.m - a.m) <= 13) period = { start: iso(a.y, a.m, a.d), end: iso(b.y, b.m, b.d) };
  } else if (pDatesFromPeriod.length === 1) {
    singleClosing = { y: pDatesFromPeriod[0].y, m: pDatesFromPeriod[0].m };
  }
  const endYear = period ? Number(period.end.slice(0, 4)) : singleClosing?.y;
  const endMonth = period ? Number(period.end.slice(5, 7)) : singleClosing?.m;
  // A row without a year is on a statement that ends in `endMonth` of `endYear`. Nothing on it is
  // dated after it ends, so a later month is last year's: a 12/30 purchase posted on a January
  // card statement is December of the year before.
  const yearFor = (month: number, given?: number): number => {
    if (given) return given;
    if (endYear !== undefined && endMonth !== undefined) return month > endMonth ? endYear - 1 : endYear;
    return opts.fallbackYear ?? new Date().getFullYear();
  };
  if (!period && !singleClosing) {
    warnings.push('No statement period found; dates without a year use ' + (opts.fallbackYear ?? new Date().getFullYear()) + '.');
  }

  // Opening / closing balances: the first opening line and the last closing line.
  // For a credit card statement, a trailing "CR" on a balance ("$50.00 CR") means a credit balance
  // (negative amount owed), whereas parseMoney signs CR positive.
  const balanceCents = (tok: string): number | null => {
    const p = parseMoney(tok);
    if (!p) return null;
    if (kind === 'card' && /\bCR$/i.test(tok.trim()) && p.cents > 0) return -p.cents;
    return p.cents;
  };
  let opening: number | null = null;
  let closing: number | null = null;
  const amountOn = (i: number, re: RegExp, which: 'opening' | 'closing'): number | null => {
    const t = texts[i];
    const m = re.exec(t);
    if (m) {
      const after = t.slice((m.index ?? 0) + m[0].length);
      // Up to the next label: "Beginning Balance Ending Balance" has no amount for the first one.
      const next = SUMMARY_LABEL_RE.exec(after);
      SUMMARY_LABEL_RE.lastIndex = 0;
      const own = next ? after.slice(0, next.index) : after;
      const tok = [...own.matchAll(MONEY_RE)].map((x) => balanceCents(x[0])).find((x) => x !== null);
      if (tok !== undefined && tok !== null) return tok;
    }
    const nextLine = texts[i + 1];
    if (!nextLine || leadingDate(nextLine, dateOrder)) return null;
    const amounts = [...nextLine.matchAll(MONEY_RE)]
      .map((x) => balanceCents(x[0]))
      .filter((x): x is number => x !== null);
    if (!amounts.length) return null;
    const labels = [...t.matchAll(SUMMARY_LABEL_RE)].map((x) => x[0]);
    const pos = labels.findIndex((l) => re.test(l));
    if (labels.length > 1 && labels.length === amounts.length && pos >= 0) return amounts[pos];
    return which === 'opening' ? amounts[0] : amounts[amounts.length - 1];
  };
  texts.forEach((t, i) => {
    if (sectionOf(t.toLowerCase(), kind) === 'skip' && !OPENING_RE.test(t) && !CLOSING_RE.test(t)) return;
    if (opening === null && OPENING_RE.test(t)) opening = amountOn(i, OPENING_RE, 'opening');
    if (CLOSING_RE.test(t)) {
      const c = amountOn(i, CLOSING_RE, 'closing');
      if (c !== null) closing = c;
    }
  });

  // Helper to detect Withdrawals/Debits vs Deposits/Credits (or Card Charges vs Payments) column headers on a line.
  const detectHeaderCols = (line: StatementLine): { outX: number | null; inX: number | null } | null => {
    if (!line.cells?.length) return null;
    let foundOut: number | null = null;
    let foundIn: number | null = null;
    const OUT_COL =
      kind === 'bank'
        ? /^(withdrawals?|debits?|payments?|charges?|amount\s+debited|subtractions|checks?|money\s+out)$/
        : /^(purchases?|charges?|debits?|cash\s+advances?|amount\s+charged)$/;
    const IN_COL =
      kind === 'bank'
        ? /^(deposits?|credits?|additions|amount\s+credited|money\s+in)$/
        : /^(payments?|credits?|payments?\s*(&|and)\s*credits?)$/;
    for (let k = 0; k < line.cells.length; k++) {
      const s = line.cells[k].str.trim().toLowerCase();
      const pair = k + 1 < line.cells.length ? `${s} ${line.cells[k + 1].str.trim().toLowerCase()}` : '';
      if (OUT_COL.test(s) || (pair && OUT_COL.test(pair))) foundOut = line.cells[k].x;
      if (IN_COL.test(s) || (pair && IN_COL.test(pair))) foundIn = line.cells[k].x;
    }
    return foundOut !== null && foundIn !== null ? { outX: foundOut, inX: foundIn } : null;
  };

  // Seed initial column headers (per-page header lines inside the loop will update these too).
  let outX: number | null = null;
  let inX: number | null = null;
  for (const l of lines) {
    const cols = detectHeaderCols(l);
    if (cols) {
      outX = cols.outX;
      inX = cols.inX;
      break;
    }
  }

  const rows: StatementRow[] = [];
  let section: Section = null;
  let prevBalance: number | null = opening;
  let last: StatementRow | null = null;

  for (let i = 0; i < texts.length; i++) {
    if (lines[i].pageBreak) {
      last = null;
      continue;
    }
    const t = texts[i];
    if (!t) continue;
    const lower = t.toLowerCase();
    // Update per-page column positions if a table header repeats on a new page.
    const pageCols = detectHeaderCols(lines[i]);
    if (pageCols) {
      outX = pageCols.outX;
      inX = pageCols.inX;
      last = null;
      continue;
    }
    // A heading never starts with a date ("01/03 DEPOSIT MOBILE" is a row, not "Deposits").
    const sec = leadingDate(t, dateOrder) ? undefined : sectionOf(lower, kind);
    if (sec !== undefined) {
      section = sec;
      last = null;
      continue;
    }
    if (OPENING_RE.test(t) || CLOSING_RE.test(t) || TOTAL_RE.test(t)) {
      last = null;
      continue;
    }
    if (section === 'skip') continue;

    // Checks Paid tables: "1234 01/05 150.00" (possibly several per line).
    if (section === 'checks') {
      const re = /(\d{3,6})\s*[*^]?\s+(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\s+(\$?\d{1,3}(?:,\d{3})*\.\d{2})/g;
      let any = false;
      for (const g of t.matchAll(re)) {
        const d = leadingDate(g[2], dateOrder);
        const money = parseMoney(g[3]);
        if (!d || !money) continue;
        any = true;
        rows.push({
          date: iso(yearFor(d.month, d.year), d.month, d.day),
          description: `Check #${g[1]}`,
          amount: centsToString(-Math.abs(money.cents)),
          checkNumber: g[1],
          signFrom: 'section',
          line: i,
        });
      }
      if (any) {
        last = null;
        continue;
      }
    }

    const d1 = leadingDate(t, dateOrder);
    if (!d1) {
      // A wrapped description: text with no date and no money right after a row.
      if (last && !trailingMoney(t).length && t.length < 80 && !/page \d+|continued/i.test(t)) last.description = `${last.description} ${t}`.trim();
      continue;
    }
    let rest = t.slice(d1.length).trim();
    // Card statements print a transaction date and a posting date.
    const d2 = leadingDate(rest, dateOrder);
    if (d2) rest = rest.slice(d2.length).trim();

    const money = trailingMoney(rest);
    if (!money.length) {
      last = null;
      continue;
    }
    // 3 trailing tokens = Debit | Credit | Balance (banks that print "0.00" in the unused column).
    // 2 trailing tokens = Amount | Balance (or Debit | Credit with no running balance).
    let amountTok = money[0];
    let balanceTok: { token: string; index: number } | null = null;
    let colDirectionFrom3Col: 'out' | 'in' | null = null;
    if (money.length === 3) {
      const leftAmt = parseMoney(money[0].token);
      const rightAmt = parseMoney(money[1].token);
      balanceTok = money[2];
      if (leftAmt && leftAmt.cents !== 0 && (!rightAmt || rightAmt.cents === 0)) {
        amountTok = money[0];
        // Determine whether left column is out (debit) or in (credit) using column headers if known.
        colDirectionFrom3Col = outX !== null && inX !== null && inX < outX ? 'in' : 'out';
      } else if (rightAmt && rightAmt.cents !== 0 && (!leftAmt || leftAmt.cents === 0)) {
        amountTok = money[1];
        colDirectionFrom3Col = outX !== null && inX !== null && inX < outX ? 'out' : 'in';
      } else {
        amountTok = money[1];
      }
    } else if (money.length >= 2) {
      amountTok = money[money.length - 2];
      balanceTok = money[money.length - 1];
    }
    const amt = parseMoney(amountTok.token);
    if (!amt || amt.cents === 0) continue;
    const bal = balanceTok ? parseMoney(balanceTok.token) : null;
    const description = rest.slice(0, money[0].index).replace(/\s+/g, ' ').trim() || 'Statement transaction';

    let cents = Math.abs(amt.cents);
    let signFrom: StatementRow['signFrom'];
    let signed: number;
    if (amt.marker) {
      signed = amt.cents;
      signFrom = 'marker';
      if (kind === 'card' && !/(?:CR|DR)$/i.test(amountTok.token.trim())) signed = amt.cents < 0 ? cents : -cents;
    } else if (bal && prevBalance !== null && Math.abs(bal.cents - prevBalance) === cents) {
      const up = bal.cents > prevBalance;
      signed = (kind === 'bank' ? up : !up) ? cents : -cents;
      signFrom = 'balance';
    } else if (colDirectionFrom3Col !== null) {
      signed = colDirectionFrom3Col === 'in' ? cents : -cents;
      signFrom = 'column';
    } else if (outX !== null && inX !== null && lines[i].cells?.length) {
      const cleanTok = amountTok.token.trim().replace(/^\(|\)$/g, '');
      const cell = lines[i].cells!.find((c) => c.str.includes(cleanTok));
      const x = cell?.x ?? null;
      if (x !== null) {
        signed = Math.abs(x - inX) < Math.abs(x - outX) ? cents : -cents;
        signFrom = 'column';
      } else {
        signed = IN_WORDS.test(description) ? cents : -cents;
        signFrom = 'guess';
      }
    } else if (section === 'in' || section === 'out' || section === 'checks') {
      signed = section === 'in' ? cents : -cents;
      signFrom = 'section';
    } else {
      signed = IN_WORDS.test(description) ? cents : -cents;
      signFrom = 'guess';
    }
    if (bal) prevBalance = bal.cents;
    else if (prevBalance !== null) prevBalance = kind === 'bank' ? prevBalance + signed : prevBalance - signed;
    cents = signed;

    // A check: "CHECK 1234", or a bare number in the Checks Paid section ("01/05 1234 150.00").
    const check = /\b(?:check|chk|ck)\s*#?\s*(\d{3,6})\b/i.exec(description) ?? (section === 'checks' ? /^#?(\d{3,6})$/.exec(description) : null);
    const row: StatementRow = {
      date: iso(yearFor(d1.month, d1.year), d1.month, d1.day),
      description: check && /^#?\d+$/.test(description) ? `Check #${check[1]}` : description,
      amount: centsToString(cents),
      ...(bal ? { balance: centsToString(bal.cents) } : {}),
      ...(check ? { checkNumber: check[1] } : {}),
      signFrom,
      line: i,
    };
    rows.push(row);
    last = row;
  }

  // No balances printed (or not read): the running balance column still says them — the last
  // row's balance is the ending balance, and the first row's balance less its amount the
  // beginning one (only when that row's sign is known, not guessed).
  const withBalance = rows.filter((r) => r.balance !== undefined);
  if (closing === null && withBalance.length) {
    closing = parseMoney(withBalance[withBalance.length - 1].balance!)?.cents ?? null;
    if (closing !== null) warnings.push('The ending balance was taken from the last running balance on the statement; check it.');
  }
  const first = rows[0];
  if (opening === null && first?.balance !== undefined && first.signFrom !== 'guess') {
    const b = parseMoney(first.balance)?.cents;
    const a = parseMoney(first.amount)?.cents;
    if (b !== undefined && a !== undefined) {
      opening = kind === 'bank' ? b - a : b + a;
      warnings.push('The beginning balance was worked out from the first running balance on the statement; check it.');
    }
  }
  if (opening === null) warnings.push('No beginning balance found on the statement.');
  if (closing === null) warnings.push('No ending balance found on the statement.');
  const guesses = rows.filter((r) => r.signFrom === 'guess').length;
  if (guesses) warnings.push(`${guesses} row${guesses === 1 ? '' : 's'} had no balance, column or section to tell money in from money out; check the highlighted signs.`);

  return {
    kind,
    rows,
    openingBalance: opening === null ? null : centsToString(opening),
    closingBalance: closing === null ? null : centsToString(closing),
    period,
    warnings,
  };
}

/** Signed cents of a statement / row amount: parseMoney's forms, or a plain "-12", "12.5"; else null. */
function amountCents(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).trim();
  const p = parseMoney(s);
  if (p) return p.cents;
  const m = /^([-+]?)(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const c = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(c)) return null;
  return m[1] === '-' ? -c : c;
}

/** Does opening + rows = closing? (For a card, whose balance is what you owe: opening − rows = closing.) */
export function tieOut(
  rows: Array<Pick<StatementRow, 'amount'>>,
  openingBalance: string | null,
  closingBalance: string | null,
  kind: StatementKind,
): TieOut {
  // Every row must be read: an amount this can't parse ("5" without cents, "1.5", garbage) must
  // never count as zero — the /api/import route ties out the rows it is about to import, and a
  // row left out of the sum would let an untied statement through as "tied out".
  // A row that is not an object (a hand-made request) is unreadable too — never a TypeError (500).
  const cents = rows.map((r) => amountCents(r && typeof r === 'object' ? r.amount : undefined));
  const sum = cents.reduce<number>((s, c) => s + (c ?? 0), 0);
  const o = openingBalance === null ? null : amountCents(openingBalance);
  const c = closingBalance === null ? null : amountCents(closingBalance);
  if (o === null || c === null || cents.some((x) => x === null)) {
    return { expected: o === null || c === null ? null : centsToString(kind === 'bank' ? c - o : o - c), extracted: centsToString(sum), difference: null, ok: false };
  }
  const expected = kind === 'bank' ? c - o : o - c;
  return { expected: centsToString(expected), extracted: centsToString(sum), difference: centsToString(expected - sum), ok: expected === sum };
}
