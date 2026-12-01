/**
 * Bill / invoice documents read from a file (drag and drop on Enter Bills and Create Invoices).
 * Pure — no I/O — so it runs the same for PDF text, offline OCR output and a local vision
 * model's transcription, and is tested on its own.
 *
 * Two readings are combined (lib/services/documentCapture.ts):
 *  1. parseDocumentText — layout heuristics on the text (the receipt parser, lib/receipts/parse.ts,
 *     for date / total / tax / number, plus due date, terms, the "Bill to" name and table rows).
 *     Always available, needs no AI.
 *  2. the company's AI (when one is set up and the routing policy allows it) answers the same
 *     fields as JSON; normalizeAiDocument checks every value it gives.
 * mergeReadings prefers the AI's values that pass the checks, falls back to the heuristics, and
 * finalizeLines makes sure the lines add up to the document (never a made-up amount).
 *
 * Money stays in decimal strings (lib/money); nothing here uses floating point for amounts.
 */
import { Money, MAX_LEDGER_AMOUNT } from '@/lib/money';
import { amountsInLine, datesInLine, parseReceiptText, receiptLines, tidyName, type ParseOptions } from '@/lib/receipts/parse';

/** Which form the document fills: a vendor's bill (Enter Bills) or a customer invoice. */
export type DocumentKind = 'bill' | 'invoice';

export interface DocumentLine {
  description: string;
  /** Quantity when printed (null: a plain amount line). */
  quantity: string | null;
  /** Price each when printed (2-4 decimals). */
  rate: string | null;
  /** Line amount, 2dp. */
  amount: string;
}

export interface ParsedDocument {
  /** Bill: the vendor who sent it. Invoice: the customer billed ("Bill to"). */
  partyName: string | null;
  /** The document's own number (vendor's invoice # / the invoice number). */
  number: string | null;
  /** ISO day. */
  date: string | null;
  dueDate: string | null;
  /** Terms as printed and tidied ("Net 30", "Due on receipt", "2% 10, Net 30"). */
  terms: string | null;
  subtotal: string | null;
  tax: string | null;
  total: string | null;
  lines: DocumentLine[];
}

// ---------------------------------------------------------------------------
// Small value checks
// ---------------------------------------------------------------------------

/** A money value as a 2dp string, or null (unparseable, or beyond what the books can hold). */
export function normMoney(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  let s = String(v).trim();
  if (!s) return null;
  const negative = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s);
  s = s.replace(/[()\s$€£¥,]|USD|CAD|EUR|GBP|AUD/gi, '').replace(/^-|-$/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const d = Money.of(s);
  if (d.abs().gt(MAX_LEDGER_AMOUNT)) return null;
  return (negative ? d.negated() : d).toFixed(2);
}

/** A quantity / unit price: up to 4 decimals, positive. */
export function normQuantity(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/[,\s$€£]/g, '').trim();
  if (!/^\d+(\.\d{1,4})?$/.test(s)) return null;
  const d = Money.of(s);
  if (!d.gt(0) || d.gt(MAX_LEDGER_AMOUNT)) return null;
  // "2.0000" → "2", "12.50" → "12.5"
  return d.toFixed(4).replace(/\.?0+$/, '');
}

/** yyyy-mm-dd of a day that exists, from 2000 on; else null. */
export function normIsoDay(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s < '2000-01-01') return null;
  const d = new Date(`${s}T12:00:00.000Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

/** A short single-line text value (names, numbers, descriptions). */
function normText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
}

// ---------------------------------------------------------------------------
// Heuristics on the text
// ---------------------------------------------------------------------------

const DUE_LABEL = /\b(due\s*date|date\s*due|payment\s*due|due\s*(on|by)|pay\s*by|please\s*pay\s*by)\b/i;

function findDueDate(lines: string[], order: 'mdy' | 'dmy'): string | null {
  for (let i = 0; i < lines.length; i++) {
    if (!DUE_LABEL.test(lines[i])) continue;
    // "Due Date: 04/13/2026", or the label alone with the date on the next line.
    const own = datesInLine(lines[i].slice(lines[i].search(DUE_LABEL)), order);
    const hit = own[0] ?? (lines[i + 1] !== undefined ? datesInLine(lines[i + 1], order)[0] : undefined);
    if (hit && hit.iso >= '2000-01-01') return hit.iso;
  }
  return null;
}

/** Payment terms, tidied to the names the Terms list uses. */
export function findTerms(lines: string[]): string | null {
  const ordered = [...lines.filter((l) => /\bterms?\b/i.test(l)), ...lines];
  for (const line of ordered) {
    const disc = /(\d{1,2}(?:\.\d+)?)\s*%\s*(\d{1,3})\s*(?:days?)?\s*[,/]?\s*net\s*[-:]?\s*(\d{1,3})\b/i.exec(line);
    if (disc) return `${disc[1]}% ${disc[2]}, Net ${disc[3]}`;
    const net = /\bnet\s*[-:]?\s*(\d{1,3})(?:\s*days?)?\b/i.exec(line);
    if (net && !/\bnet\s*(amount|payable|total|weight|pay)\b/i.test(line)) return `Net ${Number(net[1])}`;
    if (/\bdue\s*(on|upon)\s*receipt\b/i.test(line)) return 'Due on receipt';
  }
  return null;
}

const NUMBER_RE =
  /\b(?:invoice|inv|bill|statement|document|doc)\s*(?:no\.?|number|num|#)\s*[:#.]?\s*([A-Z0-9][A-Z0-9\-/.]{0,30})/i;
const NUMBER_SHORT_RE = /\binvoice\s*[:#]\s*([A-Z0-9][A-Z0-9\-/.]{0,30})/i;
const NUMBER_LABEL_ONLY = /\b(?:invoice|inv|bill)\s*(?:no\.?|number|num|#)\s*[:#.]?\s*$/i;

function findNumber(lines: string[]): string | null {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = NUMBER_RE.exec(line) ?? NUMBER_SHORT_RE.exec(line);
    if (m && /\d/.test(m[1])) return m[1].replace(/[.\-/]+$/, '');
    // The label alone, the number on the next line ("Invoice Number" / "10442").
    if (NUMBER_LABEL_ONLY.test(line)) {
      const next = (lines[i + 1] ?? '').trim().split(/\s{2,}/)[0];
      if (/^[A-Z0-9][A-Z0-9\-/.]{0,30}$/i.test(next) && /\d/.test(next)) return next;
    }
  }
  return null;
}

const BILL_TO = /^\s*(bill(?:ed)?\s*to|sold\s*to|invoice\s*to|customer(?:\s*name)?|client|attn|attention)\b\s*[:\-]?\s*(.*)$/i;
const NOT_A_NAME =
  /^(\d+\s+\S+.*\b(st|street|ave|avenue|rd|road|blvd|dr|drive|ln|lane|way|hwy|suite|ste|unit)\b|p\.?o\.?\s*box)|\b[A-Z]{2}\s+\d{5}(-\d{4})?\b|https?:\/\/|www\.|@|\btel\b|\bphone\b|\bfax\b|\d{3}[-.\s]\d{3}[-.\s]\d{4}/i;

/** A line that reads like a person's or business's name. */
function nameLike(s: string): boolean {
  const t = s.trim();
  if (t.length < 2 || NOT_A_NAME.test(t) || amountsInLine(t).length) return false;
  if (/^(customer\s*(id|#|no|number|copy)|ship\s*to|bill\s*to|date|invoice|terms|page)\b/i.test(t)) return false;
  const letters = (t.match(/[a-z]/gi) ?? []).length;
  return letters >= 2 && letters / t.replace(/\s/g, '').length >= 0.5;
}

/** The customer named in a "Bill to" / "Sold to" / "Customer:" block. */
function findBillTo(lines: string[]): string | null {
  for (let i = 0; i < lines.length; i++) {
    const m = BILL_TO.exec(lines[i]);
    if (!m || /^customer\s*(id|#|no\b|number|copy)/i.test(lines[i].trim())) continue;
    // Two columns side by side ("Bill To:  Ship To:"): the left one.
    const rest = m[2].split(/\s{2,}/)[0].replace(/^ship\s*to\s*[:\-]?\s*$/i, '').trim();
    if (rest && nameLike(rest)) return tidyName(rest.slice(0, 120));
    for (const next of lines.slice(i + 1, i + 4)) {
      const left = next.split(/\s{2,}/)[0].trim();
      if (nameLike(left)) return tidyName(left.slice(0, 120));
    }
  }
  return null;
}

/** Lines that are totals, tax, balances or payment notes, never an item or service row. */
const NOT_A_ROW =
  /sub\s*-?\s*total|\btotal\b|\btax\b|\bvat\b|\bgst\b|\bhst\b|\bpst\b|balance|amount\s*(due|paid|payable)|\bdue\b|\bpaid\b|payment|deposit|credit|discount|\bchange\b|\bcash\b|tender|\bterms?\b|invoice\s*(no|number|#|date)|\bdate\b|page\s*\d/i;

const NUM_TOKEN = /^[$€£]?\(?-?\d[\d,]*(?:\.\d+)?\)?$/;

/** One table row: "Description   qty   rate   amount" (or "Description   amount"). */
export function rowFromLine(line: string): DocumentLine | null {
  const clean = line.replace(/\d+(?:[.,]\d+)?\s*%/g, ' ').replace(/\s+/g, ' ').trim();
  if (NOT_A_ROW.test(clean)) return null;
  const tokens = clean.split(' ');
  // Trailing number columns.
  const nums: string[] = [];
  while (tokens.length && NUM_TOKEN.test(tokens[tokens.length - 1]) && nums.length < 4) nums.unshift(tokens.pop()!);
  if (!nums.length) return null;
  const amount = amountsInLine(nums[nums.length - 1])[0];
  if (!amount || !Money.of(amount).gt(0)) return null;
  let quantity: string | null = null;
  let rate: string | null = null;
  /** How many of the trailing number columns were used (amount, rate, quantity). */
  let used = 1;
  const fits = (q: string | null, r: string | null) =>
    q !== null && r !== null && Money.round2(Money.mul(q, r)).minus(amount).abs().lte('0.01');
  if (nums.length >= 3) {
    const q = normQuantity(nums[nums.length - 3]);
    const r = normQuantity(nums[nums.length - 2]);
    if (fits(q, r)) [quantity, rate, used] = [q, r, 3];
  }
  if (!quantity && nums.length >= 2) {
    const a = normQuantity(nums[nums.length - 2]);
    if (a !== null && Money.eq(a, amount)) [quantity, rate, used] = ['1', a, 2]; // rate column = amount
    else if (a !== null && !/[.,]\d+$/.test(nums[nums.length - 2])) {
      // A whole-number quantity, then the amount: the rate is the amount / quantity when exact.
      const r = Money.div(amount, a);
      if (r.decimalPlaces() <= 4) [quantity, rate, used] = [a, r.toFixed(4).replace(/\.?0+$/, ''), 2];
    }
  }
  // A quantity printed first: "2 Widgets  10.00  20.00".
  let head = tokens.join(' ');
  const lead = /^(\d{1,5}(?:\.\d+)?)\s+(?=[A-Za-z])/.exec(head);
  if (lead && !quantity && nums.length === 2) {
    const q = normQuantity(lead[1]);
    const r = normQuantity(nums[0]);
    if (fits(q, r)) {
      [quantity, rate, used] = [q, r, 2];
      head = head.slice(lead[0].length);
    }
  }
  // Number columns not used (a model number, a part number) stay in the description.
  const description = [head, ...nums.slice(0, nums.length - used)].join(' ').replace(/[\s:.\-–]+$/, '').trim();
  const letters = (description.match(/[a-z]/gi) ?? []).length;
  if (letters < 2 || datesInLine(description, 'mdy').length || NOT_A_NAME.test(description)) return null;
  return { description: description.slice(0, 300), quantity, rate, amount };
}

/** Text of a bill / invoice → the fields the forms need. Fields it is not sure about are null. */
export function parseDocumentText(kind: DocumentKind, text: string, opts: ParseOptions = {}): ParsedDocument {
  const lines = receiptLines(text ?? '');
  const base = parseReceiptText(text ?? '', opts);
  const order = opts.dateOrder ?? 'mdy';
  const rows: DocumentLine[] = [];
  for (const line of lines) {
    const row = rowFromLine(line);
    if (row) rows.push(row);
  }
  return {
    partyName: kind === 'invoice' ? findBillTo(lines) : base.vendorName,
    number: findNumber(lines) ?? base.reference,
    date: base.date,
    dueDate: findDueDate(lines, order),
    terms: findTerms(lines),
    subtotal: base.subtotal,
    tax: base.tax,
    total: base.total,
    lines: rows.slice(0, 100),
  };
}

// ---------------------------------------------------------------------------
// The AI's answer
// ---------------------------------------------------------------------------

/** The JSON the AI is asked for (lib/services/documentCapture.ts), before any checks. */
export interface AiDocumentAnswer {
  partyName?: unknown;
  number?: unknown;
  date?: unknown;
  dueDate?: unknown;
  terms?: unknown;
  subtotal?: unknown;
  tax?: unknown;
  total?: unknown;
  lines?: unknown;
}

/** Check every value the AI gave: a value that fails is dropped (null), never guessed at. */
export function normalizeAiDocument(a: AiDocumentAnswer): ParsedDocument {
  const rawLines = Array.isArray(a.lines) ? a.lines.slice(0, 100) : [];
  const lines: DocumentLine[] = [];
  for (const raw of rawLines) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const description = normText(r.description, 300);
    let amount = normMoney(r.amount);
    let quantity = normQuantity(r.quantity);
    let rate = normQuantity(r.rate);
    if (!amount && quantity && rate) amount = Money.round2(Money.mul(quantity, rate)).toFixed(2);
    if (!amount || !description || !Money.of(amount).gt(0)) continue;
    // A quantity and rate that do not make the amount are dropped (the amount is what was printed).
    if (quantity && rate && Money.round2(Money.mul(quantity, rate)).minus(amount).abs().gt('0.01')) {
      quantity = null;
      rate = null;
    }
    lines.push({ description, quantity: rate ? quantity : null, rate: quantity ? rate : null, amount });
  }
  const tax = normMoney(a.tax);
  return {
    partyName: normText(a.partyName, 120),
    number: normText(a.number, 40)?.replace(/^#\s*/, '') ?? null,
    date: normIsoDay(a.date),
    dueDate: normIsoDay(a.dueDate),
    terms: normText(a.terms, 50),
    subtotal: normMoney(a.subtotal),
    tax: tax && Money.of(tax).gte(0) ? tax : null,
    total: normMoney(a.total),
    lines,
  };
}

// ---------------------------------------------------------------------------
// Combining and finishing
// ---------------------------------------------------------------------------

function sumLines(lines: DocumentLine[]): string {
  return Money.add(...lines.map((l) => l.amount)).toFixed(2);
}

/** Do the lines make the document's subtotal, or its total (with or without the tax)? */
export function linesReconcile(doc: Pick<ParsedDocument, 'lines' | 'subtotal' | 'tax' | 'total'>): boolean {
  if (!doc.lines.length) return false;
  const sum = sumLines(doc.lines);
  const targets = [doc.subtotal, doc.total, doc.total && doc.tax ? Money.sub(doc.total, doc.tax).toFixed(2) : null];
  return targets.some((t) => t !== null && Money.eq(t, sum));
}

/**
 * The AI's values where it gave a usable one, else the heuristics'. The AI's lines are used when
 * they add up to the document, or when the heuristics found none that do.
 */
export function mergeReadings(heur: ParsedDocument, ai: ParsedDocument | null): ParsedDocument {
  if (!ai) return heur;
  const pick = <K extends keyof ParsedDocument>(k: K) => (ai[k] ?? heur[k]) as ParsedDocument[K];
  const merged: ParsedDocument = {
    partyName: pick('partyName'),
    number: pick('number'),
    date: pick('date'),
    dueDate: pick('dueDate'),
    terms: pick('terms'),
    subtotal: pick('subtotal'),
    tax: pick('tax'),
    total: pick('total'),
    lines: [],
  };
  const aiOk = linesReconcile({ ...merged, lines: ai.lines });
  const heurOk = linesReconcile({ ...merged, lines: heur.lines });
  merged.lines = aiOk || (!heurOk && ai.lines.length) ? ai.lines : heur.lines;
  return merged;
}

export interface FinishedLines {
  lines: DocumentLine[];
  /** Plain-words notes for the review (lines replaced, tax line added). */
  notes: string[];
}

/**
 * Lines ready for the form, adding up to the document:
 *  - lines that make the subtotal, on a bill with sales tax printed: a "Sales tax" line is added
 *    so the bill's total matches the vendor's (an invoice works out its own tax);
 *  - lines that do not add up to the document: one line for the amount instead, with a note;
 *  - no lines but an amount: one line for it.
 * An invoice's lines leave the tax out (the invoice's tax item adds it).
 */
export function finalizeLines(kind: DocumentKind, doc: ParsedDocument, fallbackDescription: string): FinishedLines {
  const notes: string[] = [];
  const tax = doc.tax && Money.of(doc.tax).gt(0) ? doc.tax : null;
  const beforeTax =
    doc.subtotal ?? (doc.total && tax && Money.gt(doc.total, tax) ? Money.sub(doc.total, tax).toFixed(2) : null);
  const target = kind === 'bill' ? doc.total ?? beforeTax : beforeTax ?? doc.total;
  let lines = doc.lines;
  if (lines.length && target) {
    const sum = sumLines(lines);
    if (kind === 'bill' && tax && beforeTax && Money.eq(sum, beforeTax) && doc.total && Money.eq(Money.add(beforeTax, tax), doc.total)) {
      lines = [...lines, { description: 'Sales tax', quantity: null, rate: null, amount: tax }];
    } else if (!Money.eq(sum, target) && !(kind === 'bill' && beforeTax && Money.eq(sum, beforeTax))) {
      notes.push(
        `The ${lines.length === 1 ? 'line' : `${lines.length} lines`} read came to ${sum}, not the document's ${target}: one line for ${target} was filled in instead.`,
      );
      lines = [];
    }
  }
  if (!lines.length && target && Money.of(target).gt(0)) {
    lines = [{ description: fallbackDescription, quantity: null, rate: null, amount: target }];
  }
  return { lines, notes };
}

// ---------------------------------------------------------------------------
// Terms list match (client side: the Terms list is loaded by the form)
// ---------------------------------------------------------------------------

const termsKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/\bdays?\b/g, '')
    .replace(/upon/g, 'on')
    .replace(/[^a-z0-9%]+/g, '');

/** The Terms list entry for terms read off a document ("NET 30 DAYS" → the "Net 30" entry). */
export function matchTermsChoice<T extends { value: string; label: string }>(read: string | null, choices: T[]): T | null {
  if (!read) return null;
  const k = termsKey(read);
  if (!k) return null;
  return choices.find((c) => termsKey(c.label) === k || termsKey(c.value) === k) ?? null;
}
