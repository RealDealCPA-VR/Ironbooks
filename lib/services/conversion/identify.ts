/**
 * Conversion Assistant, phase 1: say what each dropped QuickBooks file is
 * (_vr_tmp/CONVERSION-ASSISTANT-PLAN.md). Nothing is written; this only reads the file.
 *
 * For every file: its kind (lists IIF, General Ledger, Trial Balance, Account List, Open
 * Invoices, Unpaid Bills, or unknown), the dates it covers, the basis when the report prints it,
 * and problems in plain words with the exact way to export it again. Built on the importers' own
 * readers (qbGlFiles, qbGlParse, openItemsImport), so what is recognised here is what imports.
 */
import { ServiceError } from '../_base';
import { isGlHeaderCells, loadGrid, type GridRow, type GridSheet } from '../qbGlFiles';
import { parsePeriodLabel, parseReferenceSheets } from '../qbGlParse';
import { namedReportSide, parseOpenItemsGrid } from '../openItemsImport';

export type ConversionFileKind =
  | 'iif-lists'
  | 'general-ledger'
  | 'trial-balance'
  | 'account-list'
  | 'open-invoices'
  | 'unpaid-bills'
  | 'unknown';

export interface IdentifiedFile {
  name: string;
  kind: ConversionFileKind;
  /** What the person sees: "Trial Balance as of Dec 31, 2025". */
  label: string;
  /** Report period or as-of date (ISO), when the report prints one. */
  dates: { start?: string; end?: string; asOf?: string };
  basis: 'accrual' | 'cash' | null;
  /** IIF: the list sections found (ACCNT, CUST, VEND, INVITEM, CLASS, EMP, …). */
  iifSections?: string[];
  /** Rows / accounts / items found, for the review page. */
  count: number;
  /** Problems that stop this file being used, each with the fix. */
  problems: string[];
  /** Set by the conversion plan: a file the conversion does not use (it says why in its notes). */
  notUsed?: boolean;
  /**
   * The file could not be read at all (empty, an old .xls, damaged). It may be one of the reports
   * the conversion needs, so the plan never leaves it out: its problem stops the conversion.
   */
  unreadable?: boolean;
}

/** Exact QuickBooks Desktop menu paths, used in the problems' fixes. */
export const QB_EXPORT_PATHS: Record<Exclude<ConversionFileKind, 'unknown'>, string> = {
  'iif-lists': 'File → Utilities → Export → Lists to IIF Files',
  'general-ledger': 'Reports → Accountant & Taxes → General Ledger',
  'trial-balance': 'Reports → Accountant & Taxes → Trial Balance',
  'account-list': 'Reports → List → Account Listing',
  'open-invoices': 'Reports → Customers & Receivables → Open Invoices',
  'unpaid-bills': 'Reports → Vendors & Payables → Unpaid Bills Detail',
};

const LABELS: Record<ConversionFileKind, string> = {
  'iif-lists': 'QuickBooks lists (IIF)',
  'general-ledger': 'General Ledger',
  'trial-balance': 'Trial Balance',
  'account-list': 'Account Listing',
  'open-invoices': 'Open Invoices',
  'unpaid-bills': 'Unpaid Bills',
  unknown: 'Not recognised',
};

const IIF_LIST_NAMES: Record<string, string> = {
  ACCNT: 'chart of accounts',
  CUST: 'customers',
  VEND: 'vendors',
  INVITEM: 'items',
  CLASS: 'classes',
  EMP: 'employees',
  OTHERNAME: 'other names',
  TERMS: 'terms',
  TRNS: 'transactions',
};

function fmtDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/** Column headings one of the report readers here knows (General Ledger, Trial Balance, Account Listing, open items). */
function isHeadingRow(cells: string[]): boolean {
  if (isGlHeaderCells(cells)) return true;
  const s = new Set(cells.map((c) => c.trim().toLowerCase().replace(/\./g, '')));
  return (s.has('debit') && s.has('credit')) || (s.has('account') && s.has('type')) || s.has('open balance') || s.has('open bal');
}

const joinRows = (rows: GridRow[]) =>
  rows
    .map((r) => r.cells.join(' '))
    .join(' ')
    .replace(/\s+/g, ' ');

/**
 * The report's title block: the rows above the column headings, on the sheet that holds the
 * report. A workbook can start with a "QuickBooks Export Tips" sheet, whose rows are not the
 * title. Without known headings, the first rows of the file.
 */
function titleRows(sheets: GridSheet[]): GridRow[] {
  for (const s of sheets) {
    const at = s.rows.findIndex((r) => isHeadingRow(r.cells));
    if (at >= 0) return s.rows.slice(0, Math.min(at, 12));
  }
  return sheets.flatMap((s) => s.rows).slice(0, 8);
}

/**
 * The report's period from its title block. The whole block as one text first, as it always was
 * read, so every title read before reads the same. Then row by row, as the General Ledger import
 * reads it (parseGlGrid): a report for one whole month is titled "January 2024", which is a
 * period only when the text is nothing else, so it was not found in the block as a whole and the
 * file was turned down with "The report's dates were not found".
 */
function periodOf(rows: GridRow[]): { start?: string; end?: string } | undefined {
  const whole = parsePeriodLabel(joinRows(rows));
  if (whole) return whole;
  for (const r of rows) {
    const p = parsePeriodLabel(joinRows([r]));
    if (p) return p;
  }
  return undefined;
}

function basisOf(title: string): 'accrual' | 'cash' | null {
  if (/\bcash basis\b/i.test(title)) return 'cash';
  if (/\baccrual basis\b/i.test(title)) return 'accrual';
  return null;
}

function asOfOf(title: string): string | undefined {
  const m = /as of ([A-Za-z]+ \d{1,2}, \d{4})/i.exec(title);
  if (!m) return undefined;
  const p = parsePeriodLabel(`${m[1]} through ${m[1]}`);
  return p?.end;
}

function identifyIif(name: string, text: string): IdentifiedFile {
  const sections = [...new Set(text.split(/\r?\n/).filter((l) => l.startsWith('!')).map((l) => l.slice(1).split('\t')[0].trim().toUpperCase()))]
    .filter((s) => s && !s.startsWith('END'));
  const lists = sections.filter((s) => IIF_LIST_NAMES[s]).map((s) => IIF_LIST_NAMES[s]);
  const rows = text.split(/\r?\n/).filter((l) => l && !l.startsWith('!')).length;
  const problems = lists.length ? [] : [`This IIF file has no QuickBooks lists. Export them with ${QB_EXPORT_PATHS['iif-lists']}.`];
  return {
    name,
    kind: lists.length ? 'iif-lists' : 'unknown',
    label: lists.length ? `QuickBooks lists: ${lists.join(', ')}` : LABELS.unknown,
    dates: {},
    basis: null,
    iifSections: sections,
    count: rows,
    problems,
  };
}

/** Which report a grid is, trying the most specific shape first. */
function identifyGrid(name: string, sheets: GridSheet[]): IdentifiedFile {
  const rows = sheets.flatMap((s) => s.rows);
  const heading = titleRows(sheets);
  const title = joinRows(heading);
  const basis = basisOf(title);
  const period = periodOf(heading);
  const asOf = asOfOf(title);
  const base = { name, basis, dates: { ...period, ...(asOf ? { asOf } : {}) } };
  const cashProblem = (kind: Exclude<ConversionFileKind, 'unknown'>) =>
    basis === 'cash'
      ? [`This report is on a cash basis. Run it again on an accrual basis (Customize Report → Report Basis: Accrual), then export it: ${QB_EXPORT_PATHS[kind]}.`]
      : [];

  // Customer / Vendor Balance Detail: its Type, Date and Amount columns look like a General
  // Ledger's, but it is the A/R or A/P history. Say which report brings the open documents.
  const balanceDetail = /\b(customer|vendor) balance (detail|summary)\b/i.exec(title);

  // Open Invoices / Unpaid Bills: an Open Balance column.
  const hasOpenBalance = rows.some((r) => r.cells.some((c) => /^open bal(ance)?$/i.test(c.trim())));
  if (hasOpenBalance) {
    try {
      const parsed = parseOpenItemsGrid(rows);
      // A company with nothing open exports the report empty, as the checklist asks: that is an
      // answer (nothing is owed), not a problem. It stopped the whole conversion. With no lines,
      // only the title says which report it is (the parser falls back to A/R): without one, the
      // file may be an Unpaid Bills report, and must not stand as Open Invoices.
      if (!parsed.items.length && !namedReportSide(title)) {
        return {
          ...base,
          kind: 'unknown',
          label: LABELS.unknown,
          count: 0,
          problems: [
            `This looks like an Open Invoices or Unpaid Bills report with nothing in it, but its title does not say which. Export it again with its title block (Customize Report → Header/Footer: Report Title): ${QB_EXPORT_PATHS['open-invoices']} or ${QB_EXPORT_PATHS['unpaid-bills']}.`,
          ],
          unreadable: true,
        };
      }
      const kind = parsed.side === 'ar' ? 'open-invoices' : 'unpaid-bills';
      const none = parsed.items.length ? '' : `: no open ${kind === 'open-invoices' ? 'invoices' : 'bills'}`;
      return {
        ...base,
        kind,
        label: `${LABELS[kind]}${asOf ? ` as of ${fmtDate(asOf)}` : ''}${none}`,
        count: parsed.items.length,
        problems: [],
      };
    } catch (err) {
      // The Open Balance column says this is the report the conversion needs, and the reader says
      // why it cannot read it (no Type column, an amount with a decimal comma): that is a problem
      // with the reader's own fix, never a file to leave out. A Balance Detail report with such a
      // column gets its own answer below.
      if (err instanceof ServiceError && !balanceDetail) {
        return { ...base, kind: 'unknown', label: LABELS.unknown, count: rows.length, problems: [err.message], unreadable: true };
      }
      // anything else: not a usable open-items report, fall through
    }
  }
  if (balanceDetail) {
    const customer = balanceDetail[1].toLowerCase() === 'customer';
    const kind = customer ? 'open-invoices' : 'unpaid-bills';
    const report = `${customer ? 'Customer' : 'Vendor'} Balance ${balanceDetail[2].toLowerCase() === 'detail' ? 'Detail' : 'Summary'}`;
    return {
      ...base,
      kind: 'unknown',
      label: report,
      count: rows.length,
      problems: [
        `This is a ${report} report, which the conversion does not use. For the ${customer ? 'invoices customers still owe' : 'bills still to pay'}, export ${LABELS[kind]} instead (${QB_EXPORT_PATHS[kind]}).`,
      ],
    };
  }

  // General Ledger: QuickBooks' GL column headings.
  if (rows.some((r) => isGlHeaderCells(r.cells))) {
    const problems = cashProblem('general-ledger');
    // "As of December 31, 2025" (no From date) is a ledger from the first transaction: an end is enough.
    if (!period?.end) {
      problems.push(
        `The report's dates were not found. Export the General Ledger with its title block (Customize Report → Header/Footer: show Date Range): ${QB_EXPORT_PATHS['general-ledger']}.`,
      );
    }
    const range = period?.start && period.end ? `, ${fmtDate(period.start)} to ${fmtDate(period.end)}` : period?.end ? ` through ${fmtDate(period.end)}` : '';
    return {
      ...base,
      kind: 'general-ledger',
      label: `General Ledger${range}`,
      count: rows.length,
      problems,
    };
  }

  // Trial Balance / Account Listing.
  try {
    const ref = parseReferenceSheets(sheets);
    if (ref.accounts.length) {
      if (ref.kind === 'trial-balance') {
        const tbAsOf = ref.asOf ?? asOf;
        const problems = cashProblem('trial-balance');
        if (!tbAsOf) problems.push(`The Trial Balance date was not found. Export it with its title block: ${QB_EXPORT_PATHS['trial-balance']}.`);
        return {
          ...base,
          dates: { ...base.dates, ...(tbAsOf ? { asOf: tbAsOf } : {}) },
          kind: 'trial-balance',
          label: `Trial Balance${tbAsOf ? ` as of ${fmtDate(tbAsOf)}` : ''}`,
          count: ref.accounts.length,
          problems,
        };
      }
      return { ...base, kind: 'account-list', label: LABELS['account-list'], count: ref.accounts.length, problems: [] };
    }
  } catch {
    // not a reference report
  }

  return {
    ...base,
    kind: 'unknown',
    label: LABELS.unknown,
    count: rows.length,
    problems: [
      'This file is not one of the QuickBooks reports the conversion uses. Export a Trial Balance, Open Invoices, Unpaid Bills, a General Ledger or your lists (IIF) from QuickBooks.',
    ],
  };
}

/** Say what one dropped file is. Never throws for a bad file: the reason goes in `problems`. */
export async function identifyFile(file: { name: string; bytes: Uint8Array }): Promise<IdentifiedFile> {
  const { name, bytes } = file;
  const unknown = (problem: string, unreadable: boolean): IdentifiedFile => ({
    name,
    kind: 'unknown',
    label: LABELS.unknown,
    dates: {},
    basis: null,
    count: 0,
    problems: [problem],
    ...(unreadable ? { unreadable: true } : {}),
  });
  if (/\.(qbw|qbb|qbm|qbx|tlg|nd)$/i.test(name)) {
    return unknown(
      "This is QuickBooks' own company file or backup, which only QuickBooks can open. In QuickBooks, export the reports on the checklist instead.",
      false,
    );
  }
  if (bytes.length === 0) return unknown('The file is empty.', true);
  try {
    const grid = await loadGrid(bytes, name);
    if (grid.kind === 'iif') return identifyIif(name, grid.text ?? '');
    return identifyGrid(name, grid.sheets);
  } catch (err) {
    if (err instanceof ServiceError) return unknown(err.message, true);
    throw err;
  }
}

/** Every dropped file, in the order given. */
export async function identifyFiles(files: Array<{ name: string; bytes: Uint8Array }>): Promise<IdentifiedFile[]> {
  const out: IdentifiedFile[] = [];
  for (const f of files) out.push(await identifyFile(f));
  return out;
}
