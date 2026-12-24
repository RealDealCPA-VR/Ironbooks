/**
 * QuickBooks import helpers.
 *
 * Supports:
 *   - IIF (Intuit Interchange Format) — tab-delimited; header rows start with '!',
 *     data rows follow until the next header or end of file.
 *     parseIIF()  – pure parse, returns normalized objects (every row also keeps `raw`).
 *     importIIF() – parse then insert via existing services; skips duplicates.
 *     Sections:
 *       ACCNT    — full "Parent:Sub" hierarchy: parents are created first and every account
 *                  is matched by its FULL PATH (never by leaf name when leaves collide).
 *       CUST     — ship-to / bill-to addresses, terms, taxable + tax item, credit limit, CTYPE,
 *                  REP, price level, HIDDEN (inactive), contacts, CUSTFLD1-15 (labels from
 *                  CUSTNAMEDICT); "Customer:Job" → parent customer + sub-customer + job.
 *       VEND     — address, terms, VTYPE, 1099 flag, TAXID, credit limit, contacts, HIDDEN,
 *                  custom fields.
 *       EMP      — name parts, address, SSN (stored normalized, masked on output like the
 *                  employees service), hire/release dates, phone, pay type + rate, W-4 data.
 *       CLASS    — "Parent:Sub" class hierarchy.
 *       INVITEM  — every QB item type mapped to its own item type (service, inventory part,
 *                  inventory assembly, non-inventory, other charge, discount, payment, sales tax
 *                  item / group, group, subtotal); group components and assembly BOMs from
 *                  INVITEMCOMP rows when present, or from the member rows QuickBooks' own export
 *                  writes after a group (GRP … ENDGRP); sales tax items (COMPTAX) and groups
 *                  (STAX, with their members up to ENDTAX) also create sales-tax rates.
 *                  G1: QNTY (quantity on hand) with VALUE (total value; else QNTY x COST) and an
 *                  optional ASOFDATE becomes the item's opening stock through the New Item path
 *                  (lib/services/lists/openingStock.ts: Dr Inventory Asset / Cr Opening Balance
 *                  Equity + a FIFO layer). When the same file already carries that inventory asset
 *                  account's balance (an ACCNT OBAMOUNT or TRNS rows on it - the usual QuickBooks
 *                  export) the item still gets its FIFO layer, quantity on hand and average cost,
 *                  but NO journal entry is posted (it would count the value twice); a note says so.
 *       Other lists through a REGISTRY (IIF_LIST_REGISTRY): CTYPE / VTYPE / SALESREP / BUD
 *                  import into their tables (OTHERNAME, JOBTYPE, TERMS, SHIPMETH, PAYMETH, CUSTMSG,
 *                  SALESTAXCODE, TODO, VEH, PRICELEVEL via qbIifLists.ts); unknown sections are parsed and
 *                  returned under `deferred` in the import report — wiring one later is a
 *                  single registry entry.
 *       TRNS/SPL/ENDTRNS — posted as balanced journal entries; accounts matched by full path /
 *                  code, unmatched accounts auto-created under a "QB Import (review)" bucket.
 *                  With `openItems.asDocuments`, open INVOICE / BILL blocks become real
 *                  invoices / bills instead (lib/services/openItemsImport.ts).
 *
 *   - CSV / Excel (.xlsx) lists with a user-supplied column mapping:
 *     importCustomersCSV() / importVendorsCSV() / importItemsCSV() / importAccountsCSV()
 *     and importListXlsx() (same importers, rows read with the GL-import xlsx reader).
 *
 * Master-data imports write no journal entries. IIF TRNS transactions DO post
 * to the GL — through postJournalEntry, like every other document — with a
 * sourceRef of `iif:…` so re-importing the same file skips duplicates.
 */
import { systemAccountIdOrNull } from './accountRoles';
import { createHash } from 'node:crypto';
import Papa from 'papaparse';
import { and, eq, inArray, like, ne } from 'drizzle-orm';
import { csvUnsafeText } from '@/lib/csv';
import { withPlannerStats } from '@/lib/db/plannerStats';
import {
  accounts,
  assemblyComponents,
  classes as classesTable,
  customers as customersTable,
  employees as employeesTable,
  items as itemsTable,
  jobs as jobsTable,
  journalEntries,
  journalEntryLines,
  priceLevels,
  salesReps,
  taxRateComponents,
  taxRates,
  vendors as vendorsTable,
} from '@/lib/db/schema';
import { Money, allocate, toAmountString } from '@/lib/money';
import type { ServiceContext } from './_base';
import { ServiceError, inTransaction, writeAudit } from './_base';
import { createAccount, findOrCreateOpeningBalanceEquity } from './accounts';
import { createCustomer, type CustomerAddress } from './customers';
import { createVendor } from './vendors';
import { createClass } from './dimensions';
import { createItem, updateItem, type CreateItemInput, type ItemType } from './items';
import { createItemWithOpeningStock, planOpeningStock, type OpeningStockInput } from './lists/openingStock';
import { setBom } from './assemblies';
import { createJob } from './jobs';
import {
  accountTypesConflict,
  canRetypeAccount,
  finishChartReplace,
  iifTypeFor,
  prepareChartReplace,
  retypeUnusedAccount,
} from './qbStarterChart';
import { qbAccountTypeLabel } from '@/lib/accountTypes';
import { createEmployee, updateEmployee } from './payroll';
import { assertBalanced, postJournalEntry, type PostingLine } from './posting';
import { controlSideOfAccount, customerKey, customerKeyIndex, loadQbNameResolver, type QbNameRole } from './qbNameResolver';
import { assertPeriodOpen } from './fiscalPeriods';
import { createType } from './typeLists';
import { createSalesRep } from './salesReps';
import { createTaxAgency, createTaxRate, listTaxAgencies, updateTaxAgency, updateTaxRate } from './salesTax';
import { setComponents } from './combinedTax';
import { createBudget, setBudgetLine, listBudgets } from './budgets';
import { companyFiscalYearEnd, fiscalWindowFor } from './reportEngine';
import { readXlsx } from './qbGlFiles';
import * as L from './qbIifLists';
import { assignJobType } from './lists/jobTypes';
import type { IifControlRow } from './openItemsImport';
import { isRetainageAccount } from './retainageAccount';
import { importRowError } from './qbImportErrors';
import { withImportLock } from './importLock';
import { getPreferences } from './company';
import { todayInTimeZone } from '@/lib/preferences';

// ---------------------------------------------------------------------------
// IIF type+subtype mapping
// ---------------------------------------------------------------------------

/**
 * Map QuickBooks IIF ACCNTTYPE values to our (type, subtype) pairs.
 * Unmapped types fall back to ('expense', 'operating_expenses').
 */
const IIF_TYPE_MAP: Record<string, { type: string; subtype: string }> = {
  // Assets
  BANK: { type: 'asset', subtype: 'checking' },
  SAVINGS: { type: 'asset', subtype: 'savings' },
  'ACCOUNTS RECEIVABLE': { type: 'asset', subtype: 'accounts_receivable' },
  ARACCNT: { type: 'asset', subtype: 'accounts_receivable' },
  INVENTORY: { type: 'asset', subtype: 'inventory' },
  'FIXED ASSET': { type: 'asset', subtype: 'fixed_assets' },
  FIXEDASSET: { type: 'asset', subtype: 'fixed_assets' },
  OTHERASSET: { type: 'asset', subtype: 'other_asset' },
  OASSET: { type: 'asset', subtype: 'other_asset' },
  'OTHER ASSET': { type: 'asset', subtype: 'other_asset' },
  OCASSET: { type: 'asset', subtype: 'other_current_asset' },
  'OTHER CURRENT ASSET': { type: 'asset', subtype: 'other_current_asset' },

  // Liabilities
  'ACCOUNTS PAYABLE': { type: 'liability', subtype: 'accounts_payable' },
  APACCNT: { type: 'liability', subtype: 'accounts_payable' },
  ACCSPAY: { type: 'liability', subtype: 'accounts_payable' },
  'CREDIT CARD': { type: 'liability', subtype: 'credit_card' },
  CREDITCARD: { type: 'liability', subtype: 'credit_card' },
  LTLIABILITY: { type: 'liability', subtype: 'long_term_liability' },
  LTLIAB: { type: 'liability', subtype: 'long_term_liability' },
  'LONG TERM LIABILITY': { type: 'liability', subtype: 'long_term_liability' },
  OCLIABILITY: { type: 'liability', subtype: 'other_current_liability' },
  OCLIAB: { type: 'liability', subtype: 'other_current_liability' },
  'OTHER CURRENT LIABILITY': { type: 'liability', subtype: 'other_current_liability' },

  // Equity
  EQUITY: { type: 'equity', subtype: 'owners_equity' },
  'RETAINED EARNINGS': { type: 'equity', subtype: 'retained_earnings' },

  // Revenue
  INCOME: { type: 'revenue', subtype: 'sales' },
  'OTHER INCOME': { type: 'revenue', subtype: 'other_income' },
  OTHERINCOME: { type: 'revenue', subtype: 'other_income' },
  EXINC: { type: 'revenue', subtype: 'other_income' },

  // Expenses
  EXPENSE: { type: 'expense', subtype: 'operating_expenses' },
  'COST OF GOODS SOLD': { type: 'expense', subtype: 'cost_of_goods_sold' },
  COGS: { type: 'expense', subtype: 'cost_of_goods_sold' },
  'OTHER EXPENSE': { type: 'expense', subtype: 'other_expense' },
  OTHEREXPENSE: { type: 'expense', subtype: 'other_expense' },
  EXEXP: { type: 'expense', subtype: 'other_expense' },

  // Non-posting (estimates, purchase orders) — never carries amounts
  NONPOSTING: { type: 'asset', subtype: 'non_posting' },
  'NON-POSTING': { type: 'asset', subtype: 'non_posting' },
  PAYROLL: { type: 'expense', subtype: 'payroll' },
};

/**
 * QuickBooks' own IIF ACCNTTYPE codes (what QB Desktop writes on export). Consulted only when
 * IIF_TYPE_MAP has no entry, so the account-type mapping above stays the single source of
 * truth for anything it lists (wave2 foundation QB account types: OASSET / OCLIAB / LTLIAB /
 * EXINC / EXEXP are listed there and win).
 */
const QB_NATIVE_ACCNTTYPE: Record<string, { type: string; subtype: string }> = {
  AR: { type: 'asset', subtype: 'accounts_receivable' },
  FIXASSET: { type: 'asset', subtype: 'fixed_assets' },
  OASSET: { type: 'asset', subtype: 'other_asset' },
  AP: { type: 'liability', subtype: 'accounts_payable' },
  CCARD: { type: 'liability', subtype: 'credit_card' },
  OCLIAB: { type: 'liability', subtype: 'other_current_liability' },
  LTLIAB: { type: 'liability', subtype: 'long_term_liability' },
  INC: { type: 'revenue', subtype: 'sales' },
  EXINC: { type: 'revenue', subtype: 'other_income' },
  EXP: { type: 'expense', subtype: 'operating_expenses' },
  EXEXP: { type: 'expense', subtype: 'other_expense' },
};

function mapIifType(iifType: string, name?: string): { type: string; subtype: string } {
  const key = iifType.trim().toUpperCase();
  const mapped = IIF_TYPE_MAP[key] ?? QB_NATIVE_ACCNTTYPE[key] ?? { type: 'expense', subtype: 'operating_expenses' };
  // QB keeps Undeposited Funds as an Other Current Asset, but it holds cash waiting to be
  // deposited — same special case as qbGlParse.toBookkeeperType.
  if (mapped.subtype === 'other_current_asset' && name && /undeposited/i.test(name)) {
    return { type: 'asset', subtype: 'undeposited_funds' };
  }
  // IIF ACCNTTYPE has no detail type: QuickBooks writes a savings account as BANK, Inventory Asset
  // as OCASSET, Retained Earnings as EQUITY, … Refine it from the account's own name, with the
  // same rules as the General Ledger import (qbGlParse.toBookkeeperType), so a round trip keeps
  // the detail type.
  const leaf = (name ?? '').split(':').pop()!.trim().toLowerCase();
  if (leaf) {
    if (mapped.type === 'asset' && mapped.subtype === 'checking' && /saving|money market/.test(leaf)) {
      return { type: 'asset', subtype: 'savings' };
    }
    if (mapped.type === 'asset' && mapped.subtype === 'other_current_asset' && /inventory/.test(leaf)) {
      return { type: 'asset', subtype: 'inventory' };
    }
    if (mapped.type === 'equity' && mapped.subtype === 'owners_equity' && /retained earnings/.test(leaf)) {
      return { type: 'equity', subtype: 'retained_earnings' };
    }
    if (mapped.type === 'revenue' && mapped.subtype === 'sales' && /service|consult|fee/.test(leaf)) {
      return { type: 'revenue', subtype: 'service_revenue' };
    }
    if (mapped.type === 'expense' && mapped.subtype === 'operating_expenses') {
      if (/payroll|wage|salar/.test(leaf)) return { type: 'expense', subtype: 'payroll' };
      if (/\btax/.test(leaf)) return { type: 'expense', subtype: 'taxes' };
    }
  }
  return mapped;
}


// ---------------------------------------------------------------------------
// Parsed IIF shapes
// ---------------------------------------------------------------------------

export interface IIFAccount {
  /** Full QB path, e.g. "Automobile:Fuel". */
  name: string;
  accntType: string;
  desc?: string;
  accnum?: string;
  hidden?: boolean;
  /** OBAMOUNT: opening balance, debit-positive (QB IIF sign convention). */
  obAmount?: string;
}

export interface IIFAddress {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
}

export interface IIFCustomer {
  /** Full QB name; "Customer:Job" for jobs. */
  name: string;
  companyName?: string;
  email?: string;
  phone?: string;
  billAddr1?: string;
  billCity?: string;
  billState?: string;
  billZip?: string;
  billCountry?: string;
  billing?: IIFAddress | null;
  shipping?: IIFAddress | null;
  terms?: string;
  taxable?: boolean;
  taxItem?: string;
  salesTaxCode?: string;
  creditLimit?: string;
  customerType?: string;
  rep?: string;
  priceLevel?: string;
  hidden?: boolean;
  notes?: string;
  /** Contacts, alt phone, fax, resale number, job info and CUSTFLDn values by label. */
  fields?: Record<string, string>;
  raw?: Record<string, string>;
}

export interface IIFVendor {
  name: string;
  companyName?: string;
  email?: string;
  phone?: string;
  addr1?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
  address?: IIFAddress | null;
  terms?: string;
  vendorType?: string;
  is1099?: boolean;
  taxId?: string;
  creditLimit?: string;
  hidden?: boolean;
  notes?: string;
  fields?: Record<string, string>;
  raw?: Record<string, string>;
}

export interface IIFClass {
  name: string;
  hidden?: boolean;
}

export interface IIFItem {
  name: string;
  itemType: string;
  desc?: string;
  price?: string;
  cost?: string;
  /** Income account name (IIF ACCNT column). */
  incomeAccount?: string;
  cogsAccount?: string;
  assetAccount?: string;
  taxable?: boolean;
  hidden?: boolean;
  reorderPoint?: string;
  preferredVendor?: string;
  /** G1: QNTY - quantity on hand (inventory items). */
  quantityOnHand?: string;
  /** G1: VALUE / TOTALVALUE - total value of the quantity on hand (else QNTY x COST). */
  totalValue?: string;
  /** G1: ASOFDATE - as-of date of the quantity on hand (else the file's opening-balance date). */
  asOf?: string;
  /** CUSTFLD1..n values under their CUSTITEMDICT labels (item custom fields). */
  customFields?: Record<string, string>;
  raw?: Record<string, string>;
}

/**
 * Group / assembly component row: an INVITEMCOMP row (written by our IIF export), or a member
 * row of a group in QuickBooks' own list export (the INVITEM rows between a GRP row and ENDGRP).
 */
export interface IIFItemComponent {
  parent: string;
  component: string;
  quantity: string;
}

/**
 * One member of a sales tax group in QuickBooks' own list export: an INVITEM row between the
 * group's STAX row and ENDTAX. It carries the member's name only; the member's rate is on its own
 * row earlier in the file.
 */
export interface IIFTaxGroupMember {
  group: string;
  member: string;
}

export interface IIFEmployee {
  name: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  address?: IIFAddress | null;
  ssn?: string;
  phone?: string;
  hireDate?: string;
  releaseDate?: string;
  payType?: string;
  payRate?: string;
  filingStatus?: string;
  allowances?: string;
  extraWithholding?: string;
  state?: string;
  hidden?: boolean;
  raw?: Record<string, string>;
}

export interface IIFTransactionLine {
  /** Account name (or "code" / "Parent:Sub" path) as written in the IIF. */
  accnt: string;
  /** Signed amount: positive = debit, negative = credit. */
  amount: string;
  memo?: string;
  /** Payee/entity name on the row. */
  name?: string;
  className?: string;
  item?: string;
  quantity?: string;
  price?: string;
  raw?: Record<string, string>;
}

export interface IIFTransaction {
  /** TRNSTYPE, e.g. CHECK, DEPOSIT, GENERAL JOURNAL. */
  type: string;
  /** Raw DATE field from the TRNS row (e.g. 1/15/2024). */
  date?: string;
  /**
   * DATE exactly as the file wrote it, set only when the import found the file to be day-first and
   * rewrote `date` (applyIifDateOrder); `date` is then YYYY-MM-DD. parseIIF alone never sets it.
   * A transaction is told apart across imports by the date as written, read month/day/year
   * (iifKeys): that is how it was read when the file did not show its date order, and by every
   * earlier version, so the same transaction is one transaction whichever way a file is read.
   */
  dateAsWritten?: string;
  /** DOCNUM, if present. */
  num?: string;
  memo?: string;
  /** Name on the TRNS row (customer / vendor). */
  name?: string;
  dueDate?: string;
  terms?: string;
  /** PAID column: 'Y' when QB marked the invoice / bill paid. */
  paid?: boolean;
  /** Open balance when the export carries one (OPENBAL / BALANCE / AMTOPEN). */
  openBalance?: string;
  lines: IIFTransactionLine[];
}

/** A parsed list section with no dedicated parser (registry lists). */
export type IIFListRows = Array<Record<string, string>>;

export interface ParsedIIF {
  accounts: IIFAccount[];
  customers: IIFCustomer[];
  vendors: IIFVendor[];
  classes: IIFClass[];
  items: IIFItem[];
  itemComponents: IIFItemComponent[];
  /** Members of the file's sales tax groups (STAX … ENDTAX blocks), in file order. */
  taxGroupMembers: IIFTaxGroupMember[];
  employees: IIFEmployee[];
  transactions: IIFTransaction[];
  /** Every other list section keyed by its row type (CTYPE, TERMS, BUD, …). */
  lists: Record<string, IIFListRows>;
  /**
   * HDR PROD: the program that wrote the file ('Ironbooks' for our own exports, whose ACCNT
   * OBAMOUNT is each account's opening-balance entry rather than its current balance).
   */
  producer?: string;
  /** CUSTNAMEDICT custom-field labels by CUSTFLD index, per name list. */
  customFieldLabels: {
    customer: Record<number, string>;
    vendor: Record<number, string>;
    employee: Record<number, string>;
    /** Item custom-field labels (CUSTITEMDICT). */
    item?: Record<number, string>;
  };
}

/** Sections parsed by dedicated code (everything else lands in `lists`). */
const CORE_SECTIONS = new Set([
  'ACCNT', 'CUST', 'VEND', 'CLASS', 'INVITEM', 'INVITEMCOMP', 'EMP', 'TRNS', 'SPL', 'ENDTRNS',
  'CUSTNAMEDICT', 'CUSTITEMDICT', 'HDR',
]);

// ---------------------------------------------------------------------------
// Field helpers
// ---------------------------------------------------------------------------

const yes = (v: string | undefined) => !!v && /^(y|yes|true|1)$/i.test(v.trim());
const opt = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);

/** Parse an address from explicit city/state/zip columns or QB's free-form address lines. */
export function parseIifAddress(
  linesIn: Array<string | undefined>,
  explicit?: { city?: string; state?: string; zip?: string; country?: string },
): IIFAddress | null {
  const lines = linesIn.map((l) => (l ?? '').trim()).filter(Boolean);
  const out: IIFAddress = {};
  if (explicit?.city || explicit?.state || explicit?.zip) {
    out.city = explicit.city;
    out.state = explicit.state;
    out.zip = explicit.zip;
    out.country = explicit.country;
    out.line1 = lines[0];
    out.line2 = lines.slice(1).join(', ') || undefined;
  } else if (lines.length) {
    // QB writes "City, ST 12345" (optionally with a country line after it).
    let idx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^(.+?),?\s+([A-Za-z]{2})\.?\s+(\d{5}(?:-\d{4})?|[A-Z]\d[A-Z]\s?\d[A-Z]\d)$/.test(lines[i])) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) {
      const m = /^(.+?),?\s+([A-Za-z]{2})\.?\s+(\d{5}(?:-\d{4})?|[A-Z]\d[A-Z]\s?\d[A-Z]\d)$/.exec(lines[idx])!;
      out.city = m[1].replace(/,$/, '').trim();
      out.state = m[2].toUpperCase();
      out.zip = m[3];
      if (idx + 1 < lines.length) out.country = lines.slice(idx + 1).join(', ');
      const street = lines.slice(0, idx);
      out.line1 = street[0];
      out.line2 = street.slice(1).join(', ') || undefined;
    } else {
      out.line1 = lines[0];
      out.line2 = lines.slice(1).join(', ') || undefined;
    }
    if (explicit?.country) out.country = explicit.country;
  } else if (explicit?.country) {
    out.country = explicit.country;
  }
  const clean = Object.fromEntries(Object.entries(out).filter(([, v]) => v)) as IIFAddress;
  return Object.keys(clean).length ? clean : null;
}

/** Collect CUSTFLD1..15 values under their CUSTNAMEDICT labels (or "Custom n"). */
function customFieldsOf(row: Record<string, string>, labels: Record<number, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 1; i <= 15; i++) {
    const v = opt(row[`CUSTFLD${i}`]);
    if (v) out[labels[i] ?? `Custom ${i}`] = v;
  }
  return out;
}

/** Named contact / extra fields that have no dedicated column. */
function extraFields(row: Record<string, string>, map: Array<[string, string]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [col, label] of map) {
    const v = opt(row[col]);
    if (v) out[label] = v;
  }
  return out;
}

const NAME_EXTRA_FIELDS: Array<[string, string]> = [
  ['CONT1', 'Contact'],
  ['CONT2', 'Alt. Contact'],
  ['PHONE2', 'Alt. Phone'],
  ['FAXNUM', 'Fax'],
  ['SALUTATION', 'Salutation'],
  ['FIRSTNAME', 'First Name'],
  ['MIDINIT', 'M.I.'],
  ['LASTNAME', 'Last Name'],
];
const CUSTOMER_EXTRA_FIELDS: Array<[string, string]> = [
  ...NAME_EXTRA_FIELDS,
  ['RESALENUM', 'Resale Number'],
  ['SALESTAXCODE', 'Sales Tax Code'],
  ['REP', 'Rep'],
  ['JOBDESC', 'Job Description'],
  ['JOBTYPE', 'Job Type'],
  ['JOBSTATUS', 'Job Status'],
  ['JOBSTART', 'Job Start Date'],
  ['JOBPROJEND', 'Job Projected End'],
  ['JOBEND', 'Job End Date'],
];
const VENDOR_EXTRA_FIELDS: Array<[string, string]> = [
  ...NAME_EXTRA_FIELDS,
  ['PRINTAS', 'Print on Check As'],
  ['LIMIT', 'Credit Limit'],
];

// ---------------------------------------------------------------------------
// parseIIF
// ---------------------------------------------------------------------------

/**
 * Quote-aware RFC-style TSV parser for QuickBooks IIF files.
 * Handles fields wrapped in double quotes that contain embedded tabs, embedded newlines, or
 * doubled quotes (`""`), while remaining O(N) over large exports.
 */
function parseIifTsvRecords(content: string): string[][] {
  const src = content.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const len = src.length;

  for (let i = 0; i < len; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === '\t') {
      row.push(field);
      field = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < len && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c.trim() !== '')) records.push(row);
      row = [];
      continue;
    }
    field += ch;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== '')) records.push(row);
  }
  return records;
}

/**
 * Parse an IIF file string. Header rows (starting with '!') declare the field names for the
 * row type that follows; data rows (same prefix without '!') carry the values.
 */
export function parseIIF(content: string): ParsedIIF {
  const result: ParsedIIF = {
    accounts: [],
    customers: [],
    vendors: [],
    classes: [],
    items: [],
    itemComponents: [],
    taxGroupMembers: [],
    employees: [],
    transactions: [],
    lists: {},
    customFieldLabels: { customer: {}, vendor: {}, employee: {}, item: {} },
  };

  const records = parseIifTsvRecords(content);

  const headersByType = new Map<string, string[]>();
  let currentTxn: IIFTransaction | null = null;
  // Raw rows are collected first so CUSTNAMEDICT labels (anywhere in the file) apply.
  const custRows: Array<Record<string, string>> = [];
  const vendRows: Array<Record<string, string>> = [];
  const empRows: Array<Record<string, string>> = [];

  const txnLineFrom = (row: Record<string, string>): IIFTransactionLine => ({
    accnt: row.ACCNT ?? '',
    amount: row.AMOUNT ?? '0',
    memo: row.MEMO ?? undefined,
    name: row.NAME ?? undefined,
    className: row.CLASS ?? undefined,
    item: row.INVITEM ?? undefined,
    quantity: row.QNTY ?? undefined,
    price: row.PRICE ?? undefined,
    raw: row,
  });

  const noBlockBefore: Record<string, number> = {};
  const memberBlockEnd = (from: number, closer: 'ENDGRP' | 'ENDTAX', typeIndex: number): number => {
    if (from < (noBlockBefore[closer] ?? -1)) return -1;
    let j = from + 1;
    for (; j < records.length; j++) {
      const cells = records[j];
      const first = (cells[0] ?? '').trim().toUpperCase();
      if (!first) continue;
      if (first.startsWith('!')) break;
      if (first === closer) return j;
      if (first !== 'INVITEM') break;
      const type = typeIndex > 0 ? (cells[typeIndex] ?? '').trim().toUpperCase() : '';
      if (type === 'GRP' || type === 'STAX') break;
    }
    noBlockBefore[closer] = j;
    return -1;
  };

  const itemFromRow = (row: Record<string, string>): IIFItem => ({
    name: row.NAME,
    itemType: row.INVITEMTYPE ?? '',
    desc: row.DESC ?? undefined,
    price: row.PRICE ?? undefined,
    cost: row.COST ?? undefined,
    incomeAccount: row.ACCNT ?? undefined,
    cogsAccount: row.COGSACCNT ?? undefined,
    assetAccount: row.ASSETACCNT ?? undefined,
    taxable: row.TAXABLE ? yes(row.TAXABLE) : undefined,
    hidden: yes(row.HIDDEN),
    reorderPoint: row.REORDERPOINT ?? undefined,
    preferredVendor: row.PREFVEND ?? undefined,
    quantityOnHand: row.QNTY ?? row.QTYONHAND ?? undefined,
    totalValue: row.VALUE ?? row.TOTALVALUE ?? undefined,
    asOf: row.ASOFDATE ?? row.ASOF ?? undefined,
    raw: row,
  });
  /** Names (lowercase) of the items that have a row of their own, outside any group's members. */
  const ownItemRows = new Set<string>();
  /** Items read from a group's member rows: kept only when the file has no other row for them. */
  const fromMemberRows = new Set<IIFItem>();

  for (let lineNo = 0; lineNo < records.length; lineNo++) {
    const cols = records[lineNo];
    const firstCell = (cols[0] ?? '').trim();
    if (!firstCell) continue;

    if (firstCell.startsWith('!')) {
      const headerCols = [firstCell.slice(1), ...cols.slice(1)];
      const sectionKey = headerCols[0].trim().toUpperCase();
      headersByType.set(sectionKey, headerCols.map((c) => c.trim().toUpperCase()));
      continue;
    }

    const rowType = firstCell.toUpperCase();

    if (rowType === 'ENDTRNS') {
      if (currentTxn) result.transactions.push(currentTxn);
      currentTxn = null;
      continue;
    }
    if (rowType === 'ENDGRP' || rowType === 'ENDTAX') continue;

    const headers = headersByType.get(rowType);
    if (!headers) continue; // data row for a section without a header

    const row = zipIIF(headers, cols);

    switch (rowType) {
      case 'ACCNT':
        if (row.NAME) {
          result.accounts.push({
            name: row.NAME,
            accntType: row.ACCNTTYPE ?? '',
            desc: row.DESC ?? undefined,
            accnum: row.ACCNUM ?? undefined,
            hidden: yes(row.HIDDEN),
            obAmount: opt(row.OBAMOUNT),
          });
        }
        break;
      case 'CUST':
        if (row.NAME) custRows.push(row);
        break;
      case 'VEND':
        if (row.NAME) vendRows.push(row);
        break;
      case 'EMP':
        if (row.NAME || row.FIRSTNAME || row.LASTNAME) empRows.push(row);
        break;
      case 'CLASS':
        if (row.NAME) result.classes.push({ name: row.NAME, hidden: yes(row.HIDDEN) });
        break;
      case 'INVITEM':
        if (row.NAME) {
          result.items.push(itemFromRow(row));
          ownItemRows.add(row.NAME.toLowerCase());
          // A group (GRP) or sales tax group (STAX) of QuickBooks' own export: the INVITEM rows up
          // to its closing row are its members, not items of their own (each has its own row
          // earlier in the file; read as items they came out as "already exists" on a first
          // import, and the group came in empty). A blank member quantity means the group sets
          // none: 1, as for an INVITEMCOMP row without a quantity.
          const kind = (row.INVITEMTYPE ?? '').trim().toUpperCase();
          const closer = kind === 'GRP' ? 'ENDGRP' : kind === 'STAX' ? 'ENDTAX' : null;
          const end = closer ? memberBlockEnd(lineNo, closer, headers.indexOf('INVITEMTYPE')) : -1;
          if (end > lineNo) {
            for (let j = lineNo + 1; j < end; j++) {
              const member = zipIIF(headers, records[j]);
              if (!member.NAME) continue;
              if (closer === 'ENDGRP') {
                result.itemComponents.push({ parent: row.NAME, component: member.NAME, quantity: member.QNTY ?? member.QTY ?? '1' });
              } else {
                result.taxGroupMembers.push({ group: row.NAME, member: member.NAME });
              }
              // A hand-made file may define an item only here, between the group and its closing
              // row. It is still read as an item (decided below, once every row is read). Its
              // QNTY is the quantity in the group, not a quantity on hand.
              const item = { ...itemFromRow(member), quantityOnHand: undefined, totalValue: undefined };
              result.items.push(item);
              fromMemberRows.add(item);
            }
            lineNo = end;
          }
        }
        break;
      case 'INVITEMCOMP': {
        const parent = row.PARENT ?? row.GROUP ?? row.ASSEMBLY;
        const component = row.COMPONENT ?? row.ITEM ?? row.INVITEM;
        if (parent && component) {
          result.itemComponents.push({ parent, component, quantity: row.QNTY ?? row.QTY ?? '1' });
        }
        break;
      }
      case 'CUSTNAMEDICT': {
        // INDEX (0-based) + LABEL, with CUSTOMER / VENDOR / EMPLOYEE flags.
        const idx = Number(row.INDEX);
        if (Number.isInteger(idx) && row.LABEL) {
          const n = idx + 1;
          if (yes(row.CUSTOMER)) result.customFieldLabels.customer[n] = row.LABEL;
          if (yes(row.VENDOR)) result.customFieldLabels.vendor[n] = row.LABEL;
          if (yes(row.EMPLOYEE)) result.customFieldLabels.employee[n] = row.LABEL;
        }
        break;
      }
      case 'CUSTITEMDICT': {
        // Item custom-field labels: INDEX (0-based) + LABEL — values are INVITEM CUSTFLDn.
        const idx = Number(row.INDEX);
        if (Number.isInteger(idx) && row.LABEL) (result.customFieldLabels.item ??= {})[idx + 1] = row.LABEL;
        break;
      }
      case 'TRNS':
        if (currentTxn) result.transactions.push(currentTxn); // missing ENDTRNS — close defensively
        currentTxn = {
          type: row.TRNSTYPE ?? '',
          date: row.DATE ?? undefined,
          num: row.DOCNUM ?? undefined,
          memo: row.MEMO ?? undefined,
          name: row.NAME ?? undefined,
          dueDate: row.DUEDATE ?? undefined,
          terms: row.TERMS ?? undefined,
          paid: row.PAID ? yes(row.PAID) : undefined,
          openBalance: row.OPENBAL ?? row.BALANCE ?? row.AMTOPEN ?? undefined,
          lines: [txnLineFrom(row)],
        };
        break;
      case 'SPL':
        if (currentTxn) currentTxn.lines.push(txnLineFrom(row));
        break;
      case 'HDR':
        if (row.PROD?.trim()) result.producer = row.PROD.trim();
        break;
      default:
        if (!CORE_SECTIONS.has(rowType)) {
          (result.lists[rowType] ??= []).push(row);
        }
    }
  }
  if (currentTxn) result.transactions.push(currentTxn); // file ended without ENDTRNS

  // A member row is an item only when no other row of the file defines that item (and once, when
  // several groups list it). In QuickBooks' own export every member has its own row in the first
  // item block, so none of them is; in a hand-made file that lists an item only under its group,
  // the item still comes in, as it did when every member row was read as an item.
  if (fromMemberRows.size) {
    const defined = new Set(ownItemRows);
    result.items = result.items.filter((item) => {
      if (!fromMemberRows.has(item)) return true;
      const key = item.name.toLowerCase();
      if (defined.has(key)) return false;
      defined.add(key);
      return true;
    });
  }

  const labels = result.customFieldLabels;
  // Item custom fields (INVITEM CUSTFLDn under CUSTITEMDICT labels), once every label is read.
  for (const item of result.items) {
    if (!item.raw) continue;
    const fields = customFieldsOf(item.raw, labels.item ?? {});
    if (Object.keys(fields).length) item.customFields = fields;
  }
  for (const row of custRows) {
    const billing = parseIifAddress(
      [row.BADDR1, row.BADDR2, row.BADDR3, row.BADDR4, row.BADDR5],
      { city: row.BCITY, state: row.BSTATE, zip: row.BZIP, country: row.BCOUNTRY },
    );
    const shipping = parseIifAddress(
      [row.SADDR1, row.SADDR2, row.SADDR3, row.SADDR4, row.SADDR5],
      { city: row.SCITY, state: row.SSTATE, zip: row.SZIP, country: row.SCOUNTRY },
    );
    result.customers.push({
      name: row.NAME,
      companyName: opt(row.COMPANYNAME),
      email: opt(row.EMAIL),
      phone: opt(row.PHONE1),
      billAddr1: opt(row.BADDR1),
      billCity: opt(row.BCITY),
      billState: opt(row.BSTATE),
      billZip: opt(row.BZIP),
      billCountry: opt(row.BCOUNTRY),
      billing,
      shipping,
      terms: opt(row.TERMS),
      taxable: row.TAXABLE ? yes(row.TAXABLE) : undefined,
      taxItem: opt(row.TAXITEM),
      salesTaxCode: opt(row.SALESTAXCODE),
      creditLimit: opt(row.LIMIT),
      customerType: opt(row.CTYPE),
      rep: opt(row.REP),
      priceLevel: opt(row.PRICELEVEL),
      hidden: yes(row.HIDDEN),
      notes: opt(row.NOTE) ?? opt(row.NOTEPAD),
      fields: { ...extraFields(row, CUSTOMER_EXTRA_FIELDS), ...customFieldsOf(row, labels.customer) },
      raw: row,
    });
  }
  for (const row of vendRows) {
    const address = parseIifAddress(
      [row.ADDR1, row.ADDR2, row.ADDR3, row.ADDR4, row.ADDR5],
      { city: row.CITY, state: row.STATE, zip: row.ZIP, country: row.COUNTRY },
    );
    result.vendors.push({
      name: row.NAME,
      companyName: opt(row.COMPANYNAME),
      email: opt(row.EMAIL),
      phone: opt(row.PHONE1),
      addr1: opt(row.ADDR1),
      city: opt(row.CITY),
      state: opt(row.STATE),
      zip: opt(row.ZIP),
      country: opt(row.COUNTRY),
      address,
      terms: opt(row.TERMS),
      vendorType: opt(row.VTYPE),
      is1099: yes(row['1099']),
      taxId: opt(row.TAXID),
      creditLimit: opt(row.LIMIT),
      hidden: yes(row.HIDDEN),
      notes: opt(row.NOTE) ?? opt(row.NOTEPAD),
      fields: { ...extraFields(row, VENDOR_EXTRA_FIELDS), ...customFieldsOf(row, labels.vendor) },
      raw: row,
    });
  }
  for (const row of empRows) {
    const address = parseIifAddress(
      [row.ADDR1, row.ADDR2, row.ADDR3, row.ADDR4, row.ADDR5],
      { city: row.CITY, state: row.STATE, zip: row.ZIP },
    );
    result.employees.push({
      name: row.NAME ?? [row.LASTNAME, row.FIRSTNAME].filter(Boolean).join(', '),
      email: opt(row.EMAIL),
      firstName: opt(row.FIRSTNAME),
      lastName: opt(row.LASTNAME),
      address,
      ssn: opt(row.SSNO) ?? opt(row.SSN),
      phone: opt(row.PHONE1),
      hireDate: opt(row.HIREDATE),
      releaseDate: opt(row.RELEASEDATE),
      payType: opt(row.PAYTYPE) ?? opt(row.EMPTYPE),
      payRate: opt(row.PAYRATE) ?? opt(row.RATE) ?? opt(row.SALARY),
      filingStatus: opt(row.FILINGSTATUS) ?? opt(row.FEDSTATUS),
      allowances: opt(row.ALLOWANCES) ?? opt(row.FEDALLOW),
      extraWithholding: opt(row.EXTRAWH) ?? opt(row.FEDEXTRA),
      state: opt(row.STATEWH) ?? opt(row.WORKSTATE),
      hidden: yes(row.HIDDEN),
      raw: row,
    });
  }

  return result;
}

/** Parse an IIF amount string ('1,234.56', '($50.00)', '-50') → 2dp string, or null. */
export function parseIifAmount(raw: string | undefined): string | null {
  if (raw == null) return null;
  let s = raw.trim().replace(/\$/g, '');
  if (!s) return null;
  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  // A comma only as the US thousands separator (1,250.00). Dropping every comma read a decimal
  // comma — what Excel writes in a French-Canadian or European locale — 100 times too large
  // ("12,50" as 1250.00).
  if (s.includes(',')) {
    if (!/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) return null;
    s = s.replace(/,/g, '');
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return toAmountString(negative ? -n : n);
}

/**
 * Parse an IIF date ('1/15/2024', '01/15/24', '2024-01-15') → Date, or null. Month first: a file
 * found to be day-first has its dates rewritten year-first before this reads them
 * (applyIifDateOrder).
 */
export function parseIifDate(raw: string | undefined): Date | null {
  if (!raw) return null;
  const s = raw.trim();
  const parts = s.split(/[/\-.]/).map((p) => p.trim());
  if (parts.length !== 3) return null;
  let year: number;
  let month: number;
  let day: number;
  if (parts[0].length === 4) {
    year = Number(parts[0]);
    month = Number(parts[1]);
    day = Number(parts[2]);
  } else {
    month = Number(parts[0]);
    day = Number(parts[1]);
    year = Number(parts[2]);
    if (parts[2].length <= 2) year += year < 50 ? 2000 : 1900;
  }
  if (!year || !month || !day || month > 12 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(d.getTime())) return null;
  // A day the month doesn't have ("4/31", "2/30") rolled into the next month: refused instead.
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d;
}

/** Year, month, day → that calendar day, or null when the month has no such day. */
function calendarDay(year: number, month: number, day: number): Date | null {
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d : null;
}

/** One date cell of a parsed IIF file. */
interface IifDateCell {
  value: string;
  set: (v: string) => void;
  /** Where it stands in the file, in words for the import report ("the date of CHECK #1001"). */
  what: () => string;
  /** True when the date decides where something lands in the ledger. */
  posts: boolean;
}

/**
 * Every date cell the import reads from a parsed IIF file, with a way to rewrite it: TRNS / SPL
 * DATE and DUEDATE, a job's start and end, an employee's hire and release dates, an item's as-of
 * date, a budget's start date and a to-do's date. A transaction's date and an item's as-of date
 * (its opening stock) are the ones the ledger is posted by.
 */
function iifDateCells(parsed: ParsedIIF): IifDateCell[] {
  const cells: IifDateCell[] = [];
  const cell = (value: string | undefined, set: (v: string) => void, what: () => string, posts = false) => {
    if (value?.trim()) cells.push({ value, set, what, posts });
  };
  const columns = (row: Record<string, string> | undefined, names: string[], what: (column: string) => string) => {
    if (row) for (const n of names) cell(row[n], (v) => (row[n] = v), () => what(n));
  };
  for (const t of parsed.transactions) {
    const label = () => (t.num ? `${t.type || 'TRNS'} #${t.num}` : `a ${t.type || 'TRNS'} with no number`);
    cell(
      t.date,
      (v) => {
        t.dateAsWritten = t.date;
        t.date = v;
      },
      () => `the date of ${label()}`,
      true,
    );
    cell(t.dueDate, (v) => (t.dueDate = v), () => `the due date of ${label()}`);
    for (const l of t.lines) columns(l.raw, ['DATE', 'DUEDATE'], (n) => `${n === 'DATE' ? 'the date' : 'the due date'} on a row of ${label()}`);
  }
  for (const c of parsed.customers) columns(c.raw, ['JOBSTART', 'JOBEND'], (n) => `the ${n === 'JOBSTART' ? 'start' : 'end'} date of the job "${c.name}"`);
  for (const e of parsed.employees) {
    cell(e.hireDate, (v) => (e.hireDate = v), () => `the hire date of the employee "${e.name}"`);
    cell(e.releaseDate, (v) => (e.releaseDate = v), () => `the release date of the employee "${e.name}"`);
  }
  for (const i of parsed.items) cell(i.asOf, (v) => (i.asOf = v), () => `the as-of date of the item "${i.name}"`, true);
  for (const r of parsed.lists.BUD ?? []) columns(r, ['STARTDATE'], () => 'the start date of a budget');
  for (const r of parsed.lists.TODO ?? []) columns(r, ['DATE', 'ALERTDATE', 'DUEDATE', 'REMINDDATE'], () => 'a date of a to-do note');
  return cells;
}

/**
 * Work out whether a file's dates are month/day/year or day/month/year, and make the whole file
 * read that way. QuickBooks writes dates in the order of the Windows it runs on, so a file from a
 * Canadian, British or Australian machine is day-first: read month-first, every date with a day
 * over 12 was refused and the rest landed in the wrong month.
 *
 * All the dates are looked at before any is used, and one file is never read in two orders:
 *  - a date whose first number is over 12 can only be day-first; one whose second number is over
 *    12 can only be month-first;
 *  - only day-first dates of that kind: every date in the file is rewritten as YYYY-MM-DD, which
 *    every reader of the parsed file takes one way (the open-items step reads these dates too).
 *    The report says so and names one of the dates that decided it: a single mistyped date in a
 *    list (a hire date) turns every transaction of a month-first file around, and the person
 *    must be able to see why;
 *  - otherwise nothing is touched and the file reads month-first, exactly as before. That covers
 *    a file where no date decides and one whose dates point both ways (a mistyped date in an
 *    otherwise month-first file must not flip the rest). When no date decides, the report says so
 *    only if a date the ledger is posted by reads differently the two ways: a list of names with
 *    a hire date in it has nothing to check.
 *
 * A file Ironbooks itself exported is always month/day/year (iifExport.ts), so it is not looked
 * at and gets no note.
 *
 * Returns the note for the import report, or null.
 */
function applyIifDateOrder(parsed: ParsedIIF): string | null {
  if (/^ironbooks$/i.test(parsed.producer ?? '')) return null;
  const cells = iifDateCells(parsed);
  let monthFirst = 0;
  let undecidedPosting = 0;
  /** A date that can only be day-first: one the ledger is posted by when there is one, else the first. */
  let decider: IifDateCell | null = null;
  const read = cells.map((c) => {
    const parts = c.value.trim().split(/[/\-.]/).map((p) => p.trim());
    // Year first (2024-01-15) reads one way only; anything that is not three numbers is not a date.
    if (parts.length !== 3 || parts[0].length === 4 || !parts.every((p) => /^\d+$/.test(p))) return null;
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    let year = Number(parts[2]);
    if (parts[2].length <= 2) year += year < 50 ? 2000 : 1900;
    const asDayFirst = calendarDay(year, b, a);
    const asMonthFirst = calendarDay(year, a, b);
    if (asDayFirst && !asMonthFirst) {
      if (!decider || (c.posts && !decider.posts)) decider = c;
    } else if (asMonthFirst && !asDayFirst) monthFirst++;
    else if (asDayFirst && asMonthFirst && a !== b && c.posts) undecidedPosting++;
    return asDayFirst;
  });
  const dayFirst = decider as IifDateCell | null; // (assigned in the callback above)
  if (dayFirst && monthFirst === 0) {
    const note = `Dates were read as day/month/year, because ${dayFirst.what()} is ${dayFirst.value.trim()}, which can only be day/month/year. If that one date is a mistake and the file is month/day/year, the other dates were read the wrong way round.`;
    cells.forEach((c, i) => {
      const d = read[i];
      if (d) c.set(d.toISOString().slice(0, 10));
    });
    return note;
  }
  if (dayFirst) {
    return 'Dates were read as month/day/year. Some dates in this file can only be day/month/year and others only month/day/year, so the ones that are not month/day/year could not be read.';
  }
  if (monthFirst === 0 && undecidedPosting > 0) {
    return 'Dates were read as month/day/year. No date in this file has a day after the 12th, so the file does not show whether it is month/day or day/month. If it came from a computer set to day/month/year, the dates are wrong: check a few against QuickBooks.';
  }
  return null;
}

/** Zip IIF header row + data row into an object keyed by column names. */
function zipIIF(headers: string[], cols: string[]): Record<string, string> {
  const obj: Record<string, string> = {};
  for (let i = 0; i < headers.length; i++) {
    // IIF exports quote fields containing tabs/quotes: strip one pair of surrounding quotes.
    let val = cols[i]?.trim() ?? '';
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/""/g, '"');
    if (val) obj[headers[i]] = val;
  }
  return obj;
}

/** QB terms text → the short key stored on customers/vendors ('Net 30' → 'net_30'). */
export function normalizeTerms(raw: string | undefined | null): string | null {
  const s = (raw ?? '').trim().toLowerCase();
  if (!s) return null;
  if (/due on receipt/.test(s)) return 'due_on_receipt';
  return s.replace(/%/g, 'pct').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 50) || null;
}

// ---------------------------------------------------------------------------
// Import result
// ---------------------------------------------------------------------------

/** Per-row detail for anything that was skipped or imported with an adjustment. */
export interface ImportIssue {
  entity:
    | 'account' | 'customer' | 'vendor' | 'class' | 'item' | 'employee' | 'transaction'
    | 'job' | 'list' | 'invoice' | 'bill';
  name: string;
  code?: string;
  reason: 'duplicate' | 'code-collision' | 'validation' | 'unmatched-account' | 'ambiguous-account' | 'note';
  message: string;
}

/** A list section that was parsed but has no table yet (wired later via the registry). */
export interface DeferredList {
  list: string;
  label: string;
  count: number;
  note: string;
  rows: IIFListRows;
}

export interface ImportCounts {
  accounts: number;
  customers: number;
  vendors: number;
  classes: number;
  items: number;
  employees: number;
  /** Jobs created from "Customer:Job" names. */
  jobs: number;
  /** TRNS/SPL blocks posted as balanced journal entries. */
  transactions: number;
  /** Rows imported per registry list (CTYPE, VTYPE, SALESREP, BUD …). */
  lists: Record<string, number>;
  /** Parsed lists that have no table yet — returned so nothing is silently dropped. */
  deferred: DeferredList[];
  /** Open invoices / bills converted to real documents (when requested). */
  openItems?: { invoices: number; bills: number; credits: number; skipped: number };
  /**
   * G1: inventory items imported with an opening quantity on hand, and its total value.
   * `unposted` of them were brought in without a journal entry because the file already
   * carries their inventory asset account's balance.
   */
  openingStock?: { items: number; value: string; unposted?: number };
  skipped: number;
  /** One entry per skipped row (and per remap/auto-create), so users can see WHY. */
  issues: ImportIssue[];
}

export function emptyCounts(): ImportCounts {
  return {
    accounts: 0,
    customers: 0,
    vendors: 0,
    classes: 0,
    items: 0,
    employees: 0,
    jobs: 0,
    transactions: 0,
    lists: {},
    deferred: [],
    skipped: 0,
    issues: [],
  };
}

// ---------------------------------------------------------------------------
// Account rows (CSV path keeps the flat code/name dedupe)
// ---------------------------------------------------------------------------

/**
 * Import a single account definition with full dedupe / code-collision handling.
 * Used by the chart-of-accounts CSV import. Updates `counts` in place; never throws on
 * per-row validation problems.
 */
async function importAccountRow(
  ctx: ServiceContext,
  counts: ImportCounts,
  input: {
    name: string;
    code?: string;
    type: string;
    subtype: string;
    description?: string | null;
    parentId?: string | null;
    /** True when the import file explicitly provided an account type column/value. */
    typeGiven?: boolean;
    /** False when a CSV provided only a bare primary type without a subtype column. */
    subtypeExplicit?: boolean;
    /** Existing account at the same path whose type conflicted and could not be retyped. */
    conflictWith?: { code: string; name: string; type: string; subtype: string } | null;
  },
): Promise<{ id: string; code: string; retyped?: boolean } | null> {
  const name = input.name.trim();
  const typeGiven = input.typeGiven !== false;
  let conflictWith = input.conflictWith ?? null;
  // A name without Latin letters ("Касса", "現金", "Касса 1") gives a stable code made from the name,
  // as the IIF import gives it (codeFromName). Without it the row was refused, or got "-1".
  let code = input.code?.trim() || codeFromName(name);
  if (!code) {
    counts.skipped++;
    counts.issues.push({
      entity: 'account',
      name: name || '(blank)',
      reason: 'validation',
      message: 'Could not derive an account code from the name.',
    });
    return null;
  }

  const [byCode] = await ctx.db
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      type: accounts.type,
      subtype: accounts.subtype,
      parentId: accounts.parentId,
    })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, code)));

  // A code made from the name says nothing about which account it is: "Office:Telephone" and
  // "Utilities:Telephone" both give TELEPHONE. With such a code, an account of the same name is
  // this account only under the same parent; under another parent it is a different account, and
  // the row takes a free variant of the code below (the second one was dropped as "already
  // exists"). A number the file gives is the account's own: same number and name is that account.
  const sameAccount = (other: { parentId: string | null }) =>
    !!input.code?.trim() || (other.parentId ?? null) === (input.parentId ?? null);

  const incomingType = { type: input.type, subtype: input.subtype, subtypeExplicit: input.subtypeExplicit };
  const isConflict = (other: { type: string; subtype: string }) => typeGiven && accountTypesConflict(other, incomingType);

  const tryHandleExistingMatch = async (
    matched: { id: string; code: string; name: string; type: string; subtype: string; parentId: string | null },
    duplicateMessage: string,
  ): Promise<'duplicate' | 'retyped' | 'separate'> => {
    if (!isConflict(matched)) {
      counts.skipped++;
      counts.issues.push({
        entity: 'account',
        name,
        code: matched.code,
        reason: 'duplicate',
        message: duplicateMessage,
      });
      return 'duplicate';
    }
    if (await canRetypeAccount(ctx, matched, { type: input.type, subtype: input.subtype })) {
      const oldLabel = qbAccountTypeLabel(matched);
      const newLabel = qbAccountTypeLabel(incomingType);
      await retypeUnusedAccount(
        ctx,
        matched,
        { type: input.type, subtype: input.subtype },
        'Chart of accounts import: updated unused account type to match imported file',
      );
      counts.issues.push({
        entity: 'account',
        name,
        code: matched.code,
        reason: 'note',
        message: `Account "${name}" was ${oldLabel} with no postings; updated to ${newLabel} to match your imported file.`,
      });
      return 'retyped';
    }
    conflictWith = matched;
    return 'separate';
  };

  // Books imported with 1.8.14 hold an account such as "Касса 1" under the code its digit gave
  // ("-1", or a variant "-1-2" when another name gave "-1" too; see codeFromName). The CSV import
  // finds accounts by code, so the same file imported again made a second one. Such a name is
  // looked up by name, under the same parent, as an account whose code was taken is below.
  const legacyCode = input.code?.trim() ? '' : sanitiseCode(name);
  if (!byCode && legacyCode && legacyCode !== code) {
    const candidates = (
      await ctx.db
        .select({
          id: accounts.id,
          code: accounts.code,
          name: accounts.name,
          type: accounts.type,
          subtype: accounts.subtype,
          parentId: accounts.parentId,
        })
        .from(accounts)
        .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, name)))
    ).filter(sameAccount);
    const old = candidates.find((c) => !isConflict(c)) ?? candidates[0];
    if (old) {
      const action = await tryHandleExistingMatch(old, `Account "${name}" already exists (code ${old.code}).`);
      if (action === 'duplicate') return null;
      if (action === 'retyped') return { id: old.id, code: old.code, retyped: true };
    }
  }

  if (byCode && byCode.name === name && sameAccount(byCode)) {
    const action = await tryHandleExistingMatch(byCode, `Account "${name}" (code ${code}) already exists.`);
    if (action === 'duplicate') return null;
    if (action === 'retyped') return { id: byCode.id, code: byCode.code, retyped: true };
  }

  if (byCode) {
    const nameMatches = (
      await ctx.db
        .select({
          id: accounts.id,
          code: accounts.code,
          name: accounts.name,
          type: accounts.type,
          subtype: accounts.subtype,
          parentId: accounts.parentId,
        })
        .from(accounts)
        .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, name)))
    ).filter(sameAccount);
    const byName = nameMatches.find((c) => !isConflict(c)) ?? (byCode.name === name ? undefined : nameMatches[0]);
    if (byName) {
      const action = await tryHandleExistingMatch(byName, `Account "${name}" already exists (code ${byName.code}).`);
      if (action === 'duplicate') return null;
      if (action === 'retyped') return { id: byName.id, code: byName.code, retyped: true };
    }

    const remapped = await findAvailableCode(ctx, code);
    if (!remapped) {
      counts.skipped++;
      counts.issues.push({
        entity: 'account',
        name,
        code,
        reason: 'code-collision',
        message: `Code ${code} is taken by "${byCode.name}" and no free variant was found.`,
      });
      return null;
    }
    if (!conflictWith) {
      counts.issues.push({
        entity: 'account',
        name,
        code: remapped,
        reason: 'code-collision',
        message: `Code ${code} is taken by "${byCode.name}"; imported as ${remapped}.`,
      });
    }
    code = remapped;
  }

  try {
    const row = await createAccount(ctx, {
      code,
      name,
      type: input.type as never,
      subtype: input.subtype,
      description: input.description ?? null,
      parentId: input.parentId ?? null,
    });
    counts.accounts++;
    if (conflictWith) {
      counts.issues.push({
        entity: 'account',
        name,
        code,
        reason: 'note',
        message: `Account "${name}" (${qbAccountTypeLabel(incomingType)}) has a different type from existing "${conflictWith.code} ${conflictWith.name}" (${qbAccountTypeLabel(conflictWith)}). Created a separate ${qbAccountTypeLabel(incomingType)} account (${code}) so balances do not land on the wrong type.`,
      });
    }
    return { id: row.id, code };
  } catch (caught) {
    const err = importRowError(caught) ?? caught;
    if (err instanceof ServiceError && err.code === 'VALIDATION') {
      counts.skipped++;
      counts.issues.push({ entity: 'account', name, code, reason: 'validation', message: err.message });
      return null;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Account lookup by FULL PATH
// ---------------------------------------------------------------------------

export interface AccountRef {
  id: string;
  type: string;
  subtype: string;
  code: string;
  name: string;
  /** Full "Parent:Sub" path (lowercase key in byPath). */
  path: string;
}

export interface AccountLookup {
  byPath: Map<string, AccountRef>;
  /** All accounts sharing a full path (e.g. when a type conflict created a separate account). */
  byPathAll: Map<string, AccountRef[]>;
  /** Exact (lowercase) account NAME → accounts with that name (leaf names can collide). */
  byLowerName: Map<string, AccountRef[]>;
  byCode: Map<string, AccountRef>;
}

const normPath = (p: string) =>
  p.split(':').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean).join(':').toLowerCase();

export async function loadAccountLookup(ctx: ServiceContext): Promise<AccountLookup> {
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
  const byId = new Map(rows.map((r) => [r.id, r]));
  const pathOf = (id: string): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let cur = byId.get(id);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      parts.unshift(cur.name);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return parts.join(':');
  };
  const lookup: AccountLookup = { byPath: new Map(), byPathAll: new Map(), byLowerName: new Map(), byCode: new Map() };
  for (const r of rows) addToLookup(lookup, { id: r.id, type: r.type, subtype: r.subtype, code: r.code, name: r.name, path: pathOf(r.id) });
  return lookup;
}

function addToLookup(lookup: AccountLookup, ref: AccountRef) {
  const pathKey = normPath(ref.path);
  lookup.byPath.set(pathKey, ref);
  const pathList = lookup.byPathAll.get(pathKey) ?? [];
  const pIdx = pathList.findIndex((x) => x.id === ref.id);
  if (pIdx >= 0) pathList[pIdx] = ref;
  else pathList.push(ref);
  lookup.byPathAll.set(pathKey, pathList);
  const k = ref.name.trim().toLowerCase();
  const list = lookup.byLowerName.get(k) ?? [];
  const nIdx = list.findIndex((x) => x.id === ref.id);
  if (nIdx >= 0) list[nIdx] = ref;
  else list.push(ref);
  lookup.byLowerName.set(k, list);
  lookup.byCode.set(ref.code, ref);
}

/**
 * Resolve an IIF account reference. Order: FULL PATH → account number/code → exact name when
 * exactly one account has it. A full "Parent:Sub" path that is not in the books resolves to
 * null (never to a same-named leaf under another parent). Ambiguous references resolve with
 * `ambiguous` set, so a collision can never post to the wrong account.
 */
export function resolveAccountRef(
  lookup: AccountLookup,
  ref: string,
): (AccountRef & { ambiguous?: false }) | { ambiguous: true; candidates: AccountRef[] } | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const byPath = lookup.byPath.get(normPath(trimmed));
  if (byPath) return byPath;
  const byCode = lookup.byCode.get(trimmed);
  if (byCode) return byCode;
  // "10100 · Checking" style labels from reports: try the number.
  const num = /^([A-Za-z0-9][\w.-]*)\s*[·•]\s*(.+)$/.exec(trimmed);
  if (num && lookup.byCode.get(num[1])) return lookup.byCode.get(num[1])!;
  // "1300 Inventory Asset" (number, space, name — how our own list export writes an item's
  // accounts): the number only counts when the rest is that account's own name or full path,
  // so a name that merely starts with digits never resolves to an unrelated account.
  const spaced = /^([A-Za-z0-9][\w.-]*)\s+(.+)$/.exec(trimmed);
  if (spaced) {
    const acct = lookup.byCode.get(spaced[1]);
    const rest = normPath(spaced[2]);
    if (acct && (rest === acct.name.trim().replace(/\s+/g, ' ').toLowerCase() || rest === normPath(acct.path))) return acct;
  }
  const exact = lookup.byLowerName.get(trimmed.toLowerCase()) ?? [];
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return { ambiguous: true, candidates: exact };
  // A "Parent:Sub" path that is not in the books is UNKNOWN. We deliberately never fall back
  // to the leaf name: "Travel:Meals" must not post to "Entertainment:Meals" just because the
  // leaf "Meals" happens to be unique. Callers create it (or send it to the review bucket).
  return null;
}

/** resolveAccountRef narrowed to a usable account (null for unknown OR ambiguous). */
function resolveAccount(lookup: AccountLookup, ref: string): AccountRef | null {
  const r = resolveAccountRef(lookup, ref);
  return r && !('ambiguous' in r && r.ambiguous) ? (r as AccountRef) : null;
}

/**
 * IIF chart of accounts with the full "Parent:Sub" hierarchy. Parents are created before
 * children (missing parents are created with the child's type); each account is deduped by its
 * full path; codes come from ACCNUM (or the leaf name) with collision remapping.
 */
async function importIifAccounts(
  ctx: ServiceContext,
  counts: ImportCounts,
  rows: IIFAccount[],
  lookup: AccountLookup,
  obDate: Date = new Date(),
  /**
   * Post each account's OBAMOUNT as an opening balance. Off for a QuickBooks list export (its
   * OBAMOUNT is the account's CURRENT balance, which the General Ledger import brings in too).
   */
  postOpeningBalances = true,
): Promise<{ postedOpeningAccountIds: Set<string> }> {
  const postedOpeningAccountIds = new Set<string>();
  /** Every OBAMOUNT that is not posted is reported — a balance is never dropped silently. */
  const unposted = (displayPath: string, code: string | undefined, ob: string, why: string) =>
    counts.issues.push({
      entity: 'account',
      name: displayPath,
      ...(code ? { code } : {}),
      reason: 'note',
      message: `QuickBooks lists a balance of ${toAmountString(Money.of(ob))} (OBAMOUNT) for this account. It was not posted: ${why}`,
    });
  /** OBAMOUNT as an amount. One that is written but cannot be read is reported too. */
  const readOb = (def: IIFAccount | undefined, displayPath: string, code?: string): string | null => {
    const raw = def?.obAmount?.trim();
    if (!raw) return null;
    const ob = parseIifAmount(raw);
    if (ob === null) {
      counts.issues.push({
        entity: 'account',
        name: displayPath,
        ...(code ? { code } : {}),
        reason: 'note',
        message: `QuickBooks lists "${raw}" as this account's balance (OBAMOUNT). That is not an amount Ironbooks can read, so no balance was posted for this account.`,
      });
    }
    return ob;
  };
  const notOptedIn =
    "a QuickBooks list export carries each account's CURRENT balance, which your General Ledger import (or your opening-balance entry) brings in. " +
    'To use these balances as opening balances instead, import the file again with "Post account balances from this file" ticked.';
  // Non-posting accounts (estimates, purchase orders) are imported as the wave2 foundation
  // 'non_posting' subtype (IIF_TYPE_MAP NONPOSTING): they never carry amounts or reach reports.
  const typeOfPath = new Map<string, { type: string; subtype: string }>();
  for (const a of rows) typeOfPath.set(normPath(a.name), mapIifType(a.accntType, a.name));
  const defs = new Map(rows.map((a) => [normPath(a.name), a]));

  // Every path plus its ancestors, shallowest first.
  const allPaths = new Set<string>();
  for (const a of rows) {
    const segs = normPath(a.name).split(':');
    for (let i = 1; i <= segs.length; i++) allPaths.add(segs.slice(0, i).join(':'));
  }
  const ordered = [...allPaths].sort((x, y) => x.split(':').length - y.split(':').length);

  for (const key of ordered) {
    const def = defs.get(key);
    const segsOriginal = (def?.name ?? key).split(':').map((s) => s.trim()).filter(Boolean);
    const leaf = def ? segsOriginal[segsOriginal.length - 1] : titleFromKey(key, rows);
    const displayPath = def?.name ?? key;
    const existingAtPath = lookup.byPathAll.get(key) ?? (lookup.byPath.has(key) ? [lookup.byPath.get(key)!] : []);
    let typeConflictWith: AccountRef | null = null;
    if (existingAtPath.length > 0) {
      if (!def) continue;
      const incoming = typeOfPath.get(key)!;
      const typeGiven = Boolean(def.accntType?.trim());
      const compatible = existingAtPath.find((e) => !typeGiven || !accountTypesConflict(e, incoming));
      if (compatible) {
        lookup.byPath.set(key, compatible);
        counts.skipped++;
        counts.issues.push({
          entity: 'account',
          name: displayPath,
          code: compatible.code,
          reason: 'duplicate',
          message: `Account "${displayPath}" already exists.`,
        });
        const ob = readOb(def, displayPath, compatible.code);
        if (ob && !Money.isZero(ob)) {
          if (!postOpeningBalances) unposted(displayPath, compatible.code, ob, notOptedIn);
          else {
            const why = await postOpeningOnExisting(ctx, compatible, ob, obDate);
            if (why) unposted(displayPath, compatible.code, ob, why);
            else postedOpeningAccountIds.add(compatible.id);
          }
        }
        continue;
      }
      // Every existing account at this path has a different type (or control/COGS detail).
      // Retype an unused one in place; if already in use, create a separate account of the right
      // type below and report the conflict (never fold it away as a silent duplicate).
      let retyped: AccountRef | null = null;
      for (const candidate of existingAtPath) {
        if (await canRetypeAccount(ctx, candidate, incoming)) {
          const oldLabel = qbAccountTypeLabel(candidate);
          const newLabel = qbAccountTypeLabel(incoming);
          await retypeUnusedAccount(
            ctx,
            candidate,
            incoming,
            'Chart of accounts import: updated unused account type to match imported IIF',
          );
          candidate.type = incoming.type;
          candidate.subtype = incoming.subtype;
          lookup.byPath.set(key, candidate);
          counts.issues.push({
            entity: 'account',
            name: displayPath,
            code: candidate.code,
            reason: 'note',
            message: `Account "${displayPath}" was ${oldLabel} with no postings; updated to ${newLabel} to match your imported file.`,
          });
          const ob = readOb(def, displayPath, candidate.code);
          if (ob && !Money.isZero(ob)) {
            if (!postOpeningBalances) unposted(displayPath, candidate.code, ob, notOptedIn);
            else {
              const why = await postOpeningOnExisting(ctx, candidate, ob, obDate);
              if (why) unposted(displayPath, candidate.code, ob, why);
              else postedOpeningAccountIds.add(candidate.id);
            }
          }
          retyped = candidate;
          break;
        }
      }
      if (retyped) continue;
      typeConflictWith = existingAtPath[0];
    }
    const parentKey = key.includes(':') ? key.slice(0, key.lastIndexOf(':')) : null;
    const parent = parentKey ? lookup.byPath.get(parentKey) ?? null : null;
    // Type: own definition, else the first defined descendant (implicit parent).
    let t = typeOfPath.get(key);
    if (!t) {
      const child = [...typeOfPath.entries()].find(([p]) => p.startsWith(`${key}:`));
      t = child ? child[1] : { type: 'expense', subtype: 'operating_expenses' };
    }
    // A name without Latin letters or digits ("Касса", "現金") gives no code of its own: it gets
    // a stable one from the name, as the review accounts do (ensureBucketAccount). Without it the
    // account was not created, and every transaction on it went to a review account.
    let code = def?.accnum?.trim() || codeFromName(leaf);
    if (lookup.byCode.has(code)) {
      const free = await findAvailableCode(ctx, code);
      if (!free) {
        counts.skipped++;
        counts.issues.push({ entity: 'account', name: displayPath, code, reason: 'code-collision', message: `No free account code near ${code}.` });
        continue;
      }
      if (!typeConflictWith) {
        counts.issues.push({
          entity: 'account',
          name: displayPath,
          code: free,
          reason: 'code-collision',
          message: `Code ${code} is already used by "${lookup.byCode.get(code)!.path}"; imported as ${free}.`,
        });
      }
      code = free;
    }
    // A parent of a different account type cannot hold the child — keep it top level.
    let parentId = parent?.id ?? null;
    if (parent && parent.type !== t.type) {
      counts.issues.push({
        entity: 'account',
        name: displayPath,
        reason: 'note',
        message: `"${displayPath}" was created at the top level because "${parent.path}" is a different account type.`,
      });
      parentId = null;
    }
    try {
      const base = {
        code,
        name: leaf,
        type: t.type as never,
        subtype: t.subtype,
        description: def?.desc ?? (def ? null : 'Parent account created by QuickBooks IIF import.'),
        parentId,
      };
      // OBAMOUNT is debit-positive; createAccount's opening balance is in the account's natural
      // direction (credit-normal accounts flip the sign).
      const ob = readOb(def, displayPath, code);
      let row;
      if (ob && !Money.isZero(ob) && !postOpeningBalances) {
        row = await createAccount(ctx, base);
        unposted(displayPath, code, ob, notOptedIn);
      } else if (ob && !Money.isZero(ob)) {
        const natural = t.type === 'asset' || t.type === 'expense' ? Money.of(ob) : Money.of(ob).negated();
        try {
          row = await createAccount(ctx, { ...base, openingBalance: toAmountString(natural), openingBalanceDate: obDate });
          postedOpeningAccountIds.add(row.id);
        } catch (err) {
          if (!(err instanceof ServiceError)) throw err;
          row = await createAccount(ctx, base);
          counts.issues.push({
            entity: 'account',
            name: displayPath,
            code,
            reason: 'note',
            message: `The opening balance ${toAmountString(Money.of(ob))} was not posted: ${err.message}`,
          });
        }
      } else {
        row = await createAccount(ctx, base);
      }
      counts.accounts++;
      if (typeConflictWith) {
        counts.issues.push({
          entity: 'account',
          name: displayPath,
          code: row.code,
          reason: 'note',
          message: `Account "${displayPath}" (${qbAccountTypeLabel(t)}) has a different type from existing "${typeConflictWith.code} ${typeConflictWith.name}" (${qbAccountTypeLabel(typeConflictWith)}). Created a separate ${qbAccountTypeLabel(t)} account (${row.code}) so balances do not land on the wrong type.`,
        });
      }
      const ref: AccountRef = {
        id: row.id,
        type: row.type,
        subtype: row.subtype,
        code: row.code,
        name: row.name,
        path: parentId && parent ? `${parent.path}:${leaf}` : leaf,
      };
      addToLookup(lookup, ref);
      // Also index the QB path when it differs (parent kept at top level).
      lookup.byPath.set(key, ref);
      if (def?.hidden) {
        await ctx.db.update(accounts).set({ isActive: false, updatedAt: new Date() }).where(eq(accounts.id, row.id));
        await writeAudit(ctx, { action: 'update', entityType: 'account', entityId: row.id, oldValues: { isActive: true }, newValues: { isActive: false } });
      }
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        counts.skipped++;
        counts.issues.push({ entity: 'account', name: displayPath, code, reason: 'validation', message: err.message });
        continue;
      }
      throw err;
    }
  }
  return { postedOpeningAccountIds };
}

/**
 * Post an IIF OBAMOUNT (debit-positive) as the opening balance of an account that already exists
 * (e.g. one of the default chart's accounts the IIF account matched by name), against Opening
 * Balance Equity — the same entry createAccount posts for a new account. Returns why it was NOT
 * posted, or null when it was.
 */
async function postOpeningOnExisting(ctx: ServiceContext, acct: AccountRef, ob: string, date: Date): Promise<string | null> {
  if (acct.subtype === 'accounts_receivable' || acct.subtype === 'accounts_payable') {
    return "an Accounts Receivable / Payable balance must come from the customers' invoices or the vendors' bills (Migrate from QuickBooks, step 3).";
  }
  if (acct.subtype === 'non_posting') return 'a non-posting account cannot hold a balance.';
  const [used] = await ctx.db
    .select({ id: journalEntries.id })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntryLines.accountId, acct.id), ne(journalEntries.status, 'void')))
    .limit(1);
  if (used) return `"${acct.code} ${acct.name}" already has entries in Ironbooks, so its balance was left as it is.`;
  const obe = await findOrCreateOpeningBalanceEquity(ctx);
  if (obe.id === acct.id) return 'it is the Opening Balance Equity account itself (it takes the offset of the other balances).';
  const amount = toAmountString(Money.of(ob).abs());
  const debit = Money.of(ob).isPositive();
  try {
    await postJournalEntry(ctx, {
      date,
      description: `Opening balance for ${acct.code} ${acct.name}`,
      status: 'posted',
      sourceRef: `account:${acct.id}`,
      lines: debit
        ? [
            { accountId: acct.id, debit: amount, memo: 'Opening balance' },
            { accountId: obe.id, credit: amount, memo: 'Opening balance offset' },
          ]
        : [
            { accountId: acct.id, credit: amount, memo: 'Opening balance' },
            { accountId: obe.id, debit: amount, memo: 'Opening balance offset' },
          ],
    });
  } catch (err) {
    if (!(err instanceof ServiceError)) throw err;
    return err.message;
  }
  return null;
}

/** Any posted General Ledger import (qbgl:) entry in this company? */
async function hasGlImport(ctx: ServiceContext): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted'), like(journalEntries.sourceRef, 'qbgl:%')))
    .limit(1);
  return !!row;
}

/** Original-case segment name for an implicit parent path key. */
function titleFromKey(key: string, rows: IIFAccount[]): string {
  const depth = key.split(':').length;
  for (const r of rows) {
    const segs = r.name.split(':').map((s) => s.trim()).filter(Boolean);
    if (segs.length >= depth && normPath(segs.slice(0, depth).join(':')) === key) return segs[depth - 1];
  }
  return key.split(':').pop()!;
}

// ---------------------------------------------------------------------------
// Other-list registry (L4)
// ---------------------------------------------------------------------------

interface ListImportEnv {
  ctx: ServiceContext;
  counts: ImportCounts;
  lookup: AccountLookup;
  classIdByPath: Map<string, string>;
}

type ListImporter = (env: ListImportEnv, rows: IIFListRows) => Promise<number>;

interface ListRegistryEntry {
  label: string;
  /** 'early' runs before customers/vendors (type lists they reference), 'late' after accounts. */
  phase: 'early' | 'late';
  importer?: ListImporter;
  /** Shown in the import report when the list has no table yet. */
  deferredNote?: string;
}

const typeListImporter = (kind: 'customer' | 'vendor'): ListImporter => async ({ ctx, counts }, rows) => {
  const table = kind === 'customer' ? (await import('@/lib/db/schema')).customerTypes : (await import('@/lib/db/schema')).vendorTypes;
  const existing = await ctx.db.select().from(table).where(eq(table.companyId, ctx.companyId));
  const byPath = new Map<string, string>();
  const pathOf = (id: string): string => {
    const r = existing.find((e) => e.id === id);
    return r ? (r.parentId ? `${pathOf(r.parentId)}:${r.name}` : r.name) : '';
  };
  for (const e of existing) byPath.set(normPath(pathOf(e.id)), e.id);
  let n = 0;
  const sorted = [...rows].filter((r) => r.NAME).sort((a, b) => a.NAME.split(':').length - b.NAME.split(':').length);
  for (const r of sorted) {
    const segs = r.NAME.split(':').map((s) => s.trim()).filter(Boolean);
    let parentId: string | null = null;
    let path = '';
    for (let sIdx = 0; sIdx < segs.length; sIdx++) {
      const seg = segs[sIdx];
      const isLeaf = sIdx === segs.length - 1;
      path = path ? `${path}:${seg}` : seg;
      let id = byPath.get(normPath(path));
      if (!id) {
        try {
          // Only apply HIDDEN to the leaf row itself, never to an auto-created ancestor parent.
          const row = await createType(ctx, kind, { name: seg, parentId, isActive: isLeaf ? !yes(r.HIDDEN) : true });
          id = row.id;
          byPath.set(normPath(path), id);
          n++;
        } catch (caught) {
          const err = importRowError(caught) ?? caught;
          if (err instanceof ServiceError && err.code === 'VALIDATION') {
            counts.issues.push({ entity: 'list', name: r.NAME, reason: 'validation', message: err.message });
            break;
          }
          throw err;
        }
      }
      parentId = id;
    }
  }
  return n;
};

const salesRepImporter: ListImporter = async ({ ctx, counts }, rows) => {
  const existing = await ctx.db.select({ name: salesReps.name }).from(salesReps).where(eq(salesReps.companyId, ctx.companyId));
  const names = new Set(existing.map((e) => e.name.toLowerCase()));
  let n = 0;
  for (const r of rows) {
    const name = opt(r.ASSOCIATEDNAME) ?? opt(r.NAME) ?? opt(r.INITIALS);
    if (!name || names.has(name.toLowerCase())) continue;
    try {
      const created = await createSalesRep(ctx, { name, commissionRate: 0 });
      if (yes(r.HIDDEN)) {
        await ctx.db.update(salesReps).set({ isActive: false }).where(eq(salesReps.id, created.id));
      }
      names.add(name.toLowerCase());
      n++;
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        counts.issues.push({ entity: 'list', name, reason: 'validation', message: err.message });
        continue;
      }
      throw err;
    }
  }
  return n;
};

/**
 * BUD rows: ACCNT, PERIOD (MONTH / QUARTER / YEAR), AMOUNT, STARTDATE, CLASS, CUSTOMER.
 * One budget per (fiscal year, class, customer); quarter / year amounts are spread evenly
 * (penny-exact) across their months.
 */
const budgetImporter: ListImporter = async ({ ctx, counts, lookup, classIdByPath }, rows) => {
  const existing = await listBudgets(ctx);
  const budgetIds = new Map(existing.map((b) => [`${b.name}|${b.fiscalYear}`, b.id]));
  const fye = await companyFiscalYearEnd(ctx);
  // A budget by class / Customer:Job keeps that dimension (it was only in the budget's NAME, so
  // each class's budget was compared with the whole company's actuals).
  const customerIndex = customerKeyIndex(
    await ctx.db.select({ id: customersTable.id, displayName: customersTable.displayName, parentId: customersTable.parentId }).from(customersTable).where(eq(customersTable.companyId, ctx.companyId)),
  );
  let n = 0;
  for (const r of rows) {
    const start = parseIifDate(r.STARTDATE);
    const amount = parseIifAmount(r.AMOUNT);
    const acct = r.ACCNT ? resolveAccount(lookup, r.ACCNT) : null;
    if (!start || amount === null || !acct) {
      counts.issues.push({
        entity: 'list',
        name: `Budget ${r.ACCNT ?? ''}`,
        reason: 'validation',
        message: !acct ? `Budget account "${r.ACCNT ?? ''}" was not found.` : 'Budget row has no start date or amount.',
      });
      continue;
    }
    const suffix = [opt(r.CLASS), opt(r.CUSTOMER)].filter(Boolean).join(' / ');
    // Classes by their full "Parent:Sub" path (leaf names collide across parents).
    const classId = opt(r.CLASS) ? classIdByPath.get(normPath(String(opt(r.CLASS)))) ?? null : null;
    const customerId = opt(r.CUSTOMER) ? customerIndex.get(customerKey(String(opt(r.CUSTOMER)))) ?? null : null;
    // Balance-sheet accounts go to a balance-sheet budget (a P&L budget refused every such row);
    // those are company-wide, so they are not named after a class / customer.
    const balanceSheet = acct.type !== 'revenue' && acct.type !== 'expense';
    if (!balanceSheet && ((opt(r.CLASS) && !classId) || (opt(r.CUSTOMER) && !customerId))) {
      counts.issues.push({
        entity: 'list',
        name: `Budget ${r.ACCNT ?? ''}`,
        reason: 'validation',
        message: `Budget row for ${[opt(r.CLASS), opt(r.CUSTOMER)].filter(Boolean).join(' / ')}: that class / customer was not found, so it was skipped (it would have counted company-wide).`,
      });
      continue;
    }
    const name = balanceSheet ? 'QuickBooks budget (balance sheet)' : suffix ? `QuickBooks budget — ${suffix}` : 'QuickBooks budget';
    try {
      const period = (r.PERIOD ?? 'MONTH').toUpperCase();
      const months = period.startsWith('Q') ? 3 : period.startsWith('Y') ? 12 : 1;
      const parts = allocate(amount, Array.from({ length: months }, () => 1));
      for (let i = 0; i < months; i++) {
        // Each month goes to the budget of the FISCAL year it falls in (budgets are keyed by the
        // year their fiscal year ends, lines by calendar month): a July-June company's July row
        // belongs to the next year's budget, and a year spread from July runs on into the next
        // budget instead of being cut off at December.
        const mid = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 15));
        const fiscalYear = fiscalWindowFor(mid, fye).end.getUTCFullYear();
        const key = `${name}|${fiscalYear}`;
        let budgetId = budgetIds.get(key);
        if (!budgetId) {
          const b = await createBudget(ctx, { name, fiscalYear, ...(balanceSheet ? { kind: 'balance_sheet' as const } : {}) });
          budgetId = b.id;
          budgetIds.set(key, budgetId);
        }
        await setBudgetLine(ctx, {
          budgetId,
          accountId: acct.id,
          month: mid.getUTCMonth() + 1,
          amount: toAmountString(parts[i]),
          // Balance-sheet budgets are company-wide (budgets.ts).
          ...(balanceSheet ? {} : { classId, customerId }),
        });
      }
      n++;
    } catch (caught) {
      const err = importRowError(caught);
      if (err?.code !== 'VALIDATION') throw caught;
      counts.issues.push({ entity: 'list', name: `Budget ${r.ACCNT ?? ''}`, reason: 'validation', message: err.message });
    }
  }
  return n;
};

/** Adapter: a qbIifLists importer → registry importer (issues land in the import report). */
const otherListImporter =
  (fn: (ctx: ServiceContext, rows: IIFListRows, issues: L.ListIssue[]) => Promise<number>): ListImporter =>
  async ({ ctx, counts }, rows) => {
    const issues: L.ListIssue[] = [];
    const n = await fn(ctx, rows, issues);
    for (const i of issues) counts.issues.push({ entity: 'list', name: i.name, reason: i.reason ?? 'validation', message: i.message });
    return n;
  };

/**
 * IIF list registry. Adding a list = one entry here: give it an `importer` when its table
 * exists, otherwise a `deferredNote` and its parsed rows are returned in the import report.
 */
export const IIF_LIST_REGISTRY: Record<string, ListRegistryEntry> = {
  CTYPE: { label: 'Customer types', phase: 'early', importer: typeListImporter('customer') },
  VTYPE: { label: 'Vendor types', phase: 'early', importer: typeListImporter('vendor') },
  SALESREP: { label: 'Sales reps', phase: 'early', importer: salesRepImporter },
  BUD: { label: 'Budgets', phase: 'late', importer: budgetImporter },
  // Simple QB lists: imported before customers / vendors so their Terms, Sales Tax Code, Price
  // Level and Job Type link to real list entries (lib/services/qbIifLists.ts).
  OTHERNAME: { label: 'Other names', phase: 'early', importer: otherListImporter(L.importOtherNames) },
  TERMS: { label: 'Terms', phase: 'early', importer: otherListImporter(L.importTerms) },
  SHIPMETH: { label: 'Shipping methods', phase: 'early', importer: otherListImporter(L.importShipMethods) },
  PAYMETH: { label: 'Payment methods', phase: 'early', importer: otherListImporter(L.importPaymentMethods) },
  CUSTMSG: { label: 'Customer messages', phase: 'early', importer: otherListImporter(L.importCustomerMessages) },
  SALESTAXCODE: { label: 'Sales tax codes', phase: 'early', importer: otherListImporter(L.importSalesTaxCodes) },
  JOBTYPE: { label: 'Job types', phase: 'early', importer: otherListImporter(L.importJobTypes) },
  VEH: { label: 'Vehicles', phase: 'early', importer: otherListImporter(L.importVehicles) },
  PRICELEVEL: { label: 'Price levels', phase: 'early', importer: otherListImporter(L.importPriceLevels) },
  // To-dos may name customers / vendors, so they come after the name lists.
  TODO: { label: 'To Do notes', phase: 'late', importer: otherListImporter(L.importTodos) },
};

async function runListRegistry(env: ListImportEnv, lists: Record<string, IIFListRows>, phase: 'early' | 'late') {
  for (const [key, rows] of Object.entries(lists)) {
    const entry = IIF_LIST_REGISTRY[key];
    if (!rows.length) continue;
    if (!entry) {
      if (phase === 'late') {
        env.counts.deferred.push({ list: key, label: key, count: rows.length, note: 'This IIF section is not supported yet.', rows });
      }
      continue;
    }
    if (entry.phase !== phase) continue;
    if (entry.importer) {
      env.counts.lists[key] = (env.counts.lists[key] ?? 0) + (await entry.importer(env, rows));
    } else {
      env.counts.deferred.push({ list: key, label: entry.label, count: rows.length, note: entry.deferredNote ?? '', rows });
    }
  }
}

// ---------------------------------------------------------------------------
// importIIF
// ---------------------------------------------------------------------------

export interface ImportIifOptions {
  /**
   * Convert open INVOICE / BILL transactions to real documents instead of journal entries
   * (lib/services/openItemsImport.ts). `alreadyInGl` = a General Ledger import already brought
   * the A/R and A/P balances, so each document is netted against the conversion clearing
   * account and the control-account balances do not change.
   */
  openItems?: { asDocuments: boolean; alreadyInGl?: boolean };
  /**
   * Post each account's OBAMOUNT as an opening balance against Opening Balance Equity.
   * QuickBooks' File > Export > Lists to IIF writes every balance-sheet account's CURRENT balance
   * into OBAMOUNT, so for a list-only file (no TRNS rows) this is OFF by default: following it with
   * the General Ledger import would count every balance twice. Default: on only when the file
   * also carries transactions (a hand-built conversion file whose OBAMOUNTs open those
   * transactions) and no General Ledger import is in the books. `true` is refused when a General
   * Ledger import is already in the books. Every OBAMOUNT not posted is reported as an issue note.
   */
  postOpeningBalances?: boolean;
  /**
   * Date of those opening balances (YYYY-MM-DD or a Date) — for a list export, the day the
   * balances are as of. Default: the day before the file's first transaction, else today.
   */
  openingBalanceDate?: string | Date;
  /**
   * Replace the company's chart of accounts with the file's chart (lib/services/qbStarterChart.ts):
   * the file's names and numbers win, system accounts take their counterpart's name and number, and
   * the accounts the file doesn't bring that were never used are deleted (system ones made
   * inactive). Only when the file has accounts.
   */
  replaceStarterChart?: boolean;
  /**
   * Post the items' opening stock (QNTY with VALUE or COST) to the ledger. Absent or true: as
   * always (posted, unless the inventory asset account's balance is already carried). `false`:
   * every item still gets its quantity on hand and average cost, but no journal entry is posted
   * for any of them (each gets a note). For a caller that brings every balance in another way: in
   * the Conversion Assistant the Trial Balance holds Inventory, and the lists step's item stock
   * (dated today) counted it a second time.
   */
  postOpeningStock?: boolean;
  /** Skip TRNS/SPL transaction blocks (import lists only). */
  skipTransactions?: boolean;
}

/**
 * Parse an IIF string, then insert records via the existing service layer. True duplicates
 * (same full account path, same displayName, …) are skipped and reported in `issues`.
 */
export async function importIIF(
  ctx: ServiceContext,
  content: string,
  opts: ImportIifOptions = {},
): Promise<ImportCounts> {
  assertImportSize(content);
  // A bulk load: fresh planner statistics afterwards (PGlite has no autovacuum; best-effort).
  // One import at a time per company: two runs of the same file at once both passed the
  // "already imported?" checks and posted every transaction / open bill twice (importLock.ts).
  return withImportLock(ctx, () => withPlannerStats(ctx.db, 'IIF import', () => importIIFRows(ctx, content, opts)));
}

async function importIIFRows(
  ctx: ServiceContext,
  content: string,
  opts: ImportIifOptions,
): Promise<ImportCounts> {
  const parsed = parseIIF(content);
  const counts = emptyCounts();
  // Month/day or day/month: decided once for the whole file, before any date is used.
  const dateNote = applyIifDateOrder(parsed);

  // ---- Accounts (full hierarchy) ----
  // OBAMOUNT: QuickBooks' list export writes each account's CURRENT balance there, so a list-only
  // file posts none of them unless the user asked for it (ImportIifOptions.postOpeningBalances),
  // and never on top of a General Ledger import, which already holds every balance.
  const glImported = await hasGlImport(ctx);
  const obTotal = parsed.accounts.filter((a) => {
    const ob = parseIifAmount(a.obAmount);
    return !!ob && !Money.isZero(ob);
  }).length;
  if (opts.postOpeningBalances === true && glImported && obTotal > 0) {
    throw new ServiceError(
      'VALIDATION',
      'Account balances from this file can\'t be posted: a General Ledger import is already in the books and holds every account\'s balance, so they would be counted twice. Import the file without "Post account balances from this file".',
    );
  }
  // Our own list export writes each account's opening-balance ENTRY into OBAMOUNT (and leaves it
  // out of the journal export), so those post by default.
  const ownExport = /^ironbooks$/i.test(parsed.producer ?? '');
  const postOpening =
    !glImported && (opts.postOpeningBalances ?? (parsed.transactions.length > 0 || ownExport));
  // Replace the chart: accounts already there take their counterpart's name and number first,
  // so the accounts below use them instead of creating duplicates.
  const replaceStarter = opts.replaceStarterChart === true && parsed.accounts.length > 0;
  // Canonical QuickBooks type codes (the file may use aliases such as ARACCNT or EXPENSE).
  const starterChart = replaceStarter
    ? parsed.accounts.map((a) => {
        const t = mapIifType(a.accntType, a.name);
        return {
          name: a.name,
          accntType: iifTypeFor(t.type, t.subtype),
          number: a.accnum?.trim() || undefined,
          type: a.accntType?.trim() ? t.type : undefined,
          subtype: a.accntType?.trim() ? t.subtype : undefined,
          subtypeExplicit: Boolean(a.accntType?.trim()),
        };
      })
    : [];
  const starterPlan = replaceStarter ? await prepareChartReplace(ctx, starterChart, counts) : null;
  const lookup = await loadAccountLookup(ctx);
  // Opening balances (OBAMOUNT) are dated as the user chose, else the day before the file's first
  // transaction (QB has no opening-balance date in the IIF), or today when it has none.
  // (A loop, not Math.min(...dates): spreading 150,000 dates as arguments overflows the stack.)
  let firstTxn: number | null = null;
  for (const t of parsed.transactions) {
    const d = parseIifDate(t.date)?.getTime();
    if (d !== undefined && (firstTxn === null || d < firstTxn)) firstTxn = d;
  }
  let obDate: Date;
  if (opts.openingBalanceDate) {
    const raw = opts.openingBalanceDate;
    const d =
      raw instanceof Date ? raw : /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00.000Z`) : null;
    if (!d || Number.isNaN(d.getTime())) {
      throw new ServiceError('VALIDATION', 'The opening balance date must be a date (YYYY-MM-DD).');
    }
    obDate = d;
  } else {
    obDate = firstTxn !== null ? new Date(firstTxn - 86_400_000) : await companyToday(ctx);
  }
  const { postedOpeningAccountIds } = await importIifAccounts(ctx, counts, parsed.accounts, lookup, obDate, postOpening);
  if (!postOpening && obTotal > 0) {
    counts.issues.unshift({
      entity: 'list',
      name: 'Account balances (OBAMOUNT)',
      reason: 'note',
      message:
        `${obTotal} account balance(s) in this file were NOT posted. QuickBooks' "Export Lists to IIF" writes each account's current balance, ` +
        (glImported
          ? 'and your General Ledger import already holds those balances.'
          : 'which the General Ledger import (step 2) brings in with the full history. If you are not importing the General Ledger, import this file again with "Post account balances from this file" ticked and the date the balances are as of.'),
    });
  }

  // ---- Classes ("Parent:Sub") ----
  const classIdByPath = await importIifClasses(ctx, counts, parsed.classes);

  const env: ListImportEnv = { ctx, counts, lookup, classIdByPath };
  await runListRegistry(env, parsed.lists, 'early');

  // ---- Sales tax rates of the file's sales tax items (the customers below name them) ----
  const taxGroups = await importIifTaxRates(ctx, counts, parsed.items, parsed.taxGroupMembers, lookup);

  // ---- Customers (parents first; "Customer:Job" → sub-customer + job) ----
  await importIifCustomers(ctx, counts, parsed.customers);

  // ---- Vendors ----
  await importIifVendors(ctx, counts, parsed.vendors);

  // ---- Items (INVITEM) + group / assembly components ----
  // Inventory asset accounts whose balance this file already brings in (opening balance or
  // transactions), or a General Ledger import already brought: item QNTY on those accounts is
  // not posted again (it would double the stock).
  const carriedAccountIds = await glImportedAssetAccountIds(ctx);
  for (const id of postedOpeningAccountIds) carriedAccountIds.add(id);
  // Of those, the accounts whose balance is NOT in the books yet: the file lists it and it was
  // not posted here (the item note must not say it is already there).
  const awaitedAccountIds = new Set<string>();
  // An account with a QuickBooks balance in this file is carried whether or not that balance is
  // posted here: when it isn't, the balance comes from the General Ledger or Trial Balance import
  // (the documented order is lists first, then the GL). Posting the item quantities' stock entry
  // on it as well doubled the inventory once the GL arrived, and the GL import then refused.
  for (const a of parsed.accounts) {
    const ob = parseIifAmount(a.obAmount);
    if (!ob || Money.of(ob).isZero()) continue;
    const r = resolveAccountRef(lookup, a.name);
    if (r && !('ambiguous' in r && r.ambiguous)) {
      const id = (r as AccountRef).id;
      if (!carriedAccountIds.has(id)) awaitedAccountIds.add(id);
      carriedAccountIds.add(id);
    }
  }
  for (const t of parsed.transactions) {
    for (const l of t.lines) {
      const r = resolveAccountRef(lookup, l.accnt);
      if (r && !('ambiguous' in r && r.ambiguous)) carriedAccountIds.add((r as AccountRef).id);
    }
  }
  await importIifItems(ctx, counts, lookup, parsed.items, parsed.itemComponents, {
    obDate,
    carriedAccountIds,
    awaitedAccountIds,
    postStock: opts.postOpeningStock !== false,
    taxGroupsExplained: taxGroups.explained,
    taxGroupPercent: taxGroups.groupPercent,
  });

  // ---- Employees (EMP) ----
  await importIifEmployees(ctx, counts, parsed.employees);

  // ---- Late registry lists (budgets etc.) ----
  await runListRegistry(env, parsed.lists, 'late');

  // ---- Transactions ----
  let txns = opts.skipTransactions ? [] : parsed.transactions;
  let redirectControl: { accountId: string } | undefined;
  // Worked out once, so the ledger and the open documents agree on what is already in the books.
  let prepared: IifPrepared | null = null;
  if (opts.openItems?.asDocuments) {
    const { importOpenItemsFromIif } = await import('./openItemsImport');
    const docTypes = new Set(['INVOICE', 'BILL', 'CREDIT MEMO', 'BILL REFUND', 'BILLCRED', 'CREDITMEMO']);
    const docTxns = txns.filter((t) => docTypes.has(t.type.trim().toUpperCase()));
    txns = txns.filter((t) => !docTypes.has(t.type.trim().toUpperCase()));
    // Named A/R / A/P rows of payments, bill payments, refunds and journals in the same file are
    // applied to that customer's / vendor's open documents (QuickBooks' real per-name balance),
    // because below those rows themselves are re-pointed to the conversion account.
    prepared = await prepareIifTransactions(ctx, counts, txns, lookup);
    const r = await importOpenItemsFromIif(ctx, docTxns, {
      alreadyInGl: !!opts.openItems.alreadyInGl,
      controlRows: await collectIifControlRows(ctx, counts, txns, prepared),
    });
    counts.openItems = { invoices: r.invoices, bills: r.bills, credits: r.credits, skipped: r.skipped };
    counts.skipped += r.skipped;
    for (const i of r.issues) counts.issues.push(i); // one per document: never spread as arguments
    // The open documents now carry the WHOLE A/R and A/P detail (each at its open balance, i.e.
    // already net of every payment QuickBooks applied). Payments, bill payments, deposits or
    // journal rows in the same file that touch A/R or A/P would reduce the control account a
    // second time (e.g. the payment of an invoice skipped as PAID), so those rows are re-pointed
    // to the same conversion account the documents were posted against. Control == aging holds.
    if (txns.length) {
      const { ensureConversionAccount } = await import('./openItemsImport');
      redirectControl = { accountId: await ensureConversionAccount(ctx, !!opts.openItems.alreadyInGl) };
    }
  }
  if (txns.length) {
    prepared ??= await prepareIifTransactions(ctx, counts, txns, lookup);
    await importIifTransactions(ctx, counts, txns, prepared, classIdByPath, redirectControl);
  }

  // Last, once nothing else in the file can still refer to them: the starter accounts the file
  // didn't bring and that were never used are removed.
  if (starterPlan) await finishChartReplace(ctx, starterChart, starterPlan, counts);

  if (dateNote) counts.issues.push({ entity: 'list', name: 'Dates', reason: 'note', message: dateNote });

  return counts;
}

async function importIifClasses(ctx: ServiceContext, counts: ImportCounts, rows: IIFClass[]) {
  const existing = await ctx.db
    .select({ id: classesTable.id, name: classesTable.name, parentId: classesTable.parentId })
    .from(classesTable)
    .where(eq(classesTable.companyId, ctx.companyId));
  const pathOf = (id: string, seen = new Set<string>()): string => {
    const c = existing.find((r) => r.id === id);
    if (!c || seen.has(id)) return '';
    seen.add(id);
    return c.parentId ? `${pathOf(c.parentId, seen)}:${c.name}` : c.name;
  };
  const byPath = new Map<string, string>();
  for (const c of existing) byPath.set(normPath(pathOf(c.id)), c.id);

  const sorted = [...rows].sort((a, b) => a.name.split(':').length - b.name.split(':').length);
  for (const cls of sorted) {
    const segs = cls.name.split(':').map((s) => s.trim()).filter(Boolean);
    if (!segs.length) continue;
    if (byPath.has(normPath(cls.name))) {
      counts.skipped++;
      counts.issues.push({ entity: 'class', name: cls.name, reason: 'duplicate', message: `Class "${cls.name}" already exists.` });
      continue;
    }
    let parentId: string | null = null;
    let path = '';
    for (let sIdx = 0; sIdx < segs.length; sIdx++) {
      const seg = segs[sIdx];
      const isLeaf = sIdx === segs.length - 1;
      path = path ? `${path}:${seg}` : seg;
      let id = byPath.get(normPath(path));
      if (!id) {
        try {
          const row = await createClass(ctx, { name: seg, parentId });
          if (isLeaf && cls.hidden) {
            await ctx.db.update(classesTable).set({ isActive: false }).where(eq(classesTable.id, row.id));
          }
          id = row.id;
          byPath.set(normPath(path), id);
          existing.push({ id, name: seg, parentId });
          counts.classes++;
        } catch (caught) {
          const err = importRowError(caught) ?? caught;
          if (err instanceof ServiceError && err.code === 'VALIDATION') {
            counts.skipped++;
            counts.issues.push({ entity: 'class', name: cls.name, reason: 'validation', message: err.message });
            break;
          }
          throw err;
        }
      }
      parentId = id;
    }
  }
  return byPath;
}

/** Look up rows of a name-keyed table (lowercase name → id). */
async function nameMap(ctx: ServiceContext, table: typeof priceLevels | typeof taxRates): Promise<Map<string, string>> {
  const rows = await ctx.db.select({ id: table.id, name: table.name }).from(table).where(eq(table.companyId, ctx.companyId));
  return new Map(rows.map((r) => [r.name.toLowerCase(), r.id]));
}

async function typeIdMap(ctx: ServiceContext, kind: 'customer' | 'vendor'): Promise<Map<string, string>> {
  const schema = await import('@/lib/db/schema');
  const table = kind === 'customer' ? schema.customerTypes : schema.vendorTypes;
  const rows = await ctx.db.select().from(table).where(eq(table.companyId, ctx.companyId));
  const pathOf = (id: string): string => {
    const r = rows.find((e) => e.id === id);
    return r ? (r.parentId ? `${pathOf(r.parentId)}:${r.name}` : r.name) : '';
  };
  return new Map(rows.map((r) => [normPath(pathOf(r.id)), r.id]));
}

const toCustomerAddress = (a: IIFAddress | null | undefined): CustomerAddress | null =>
  a ? { line1: a.line1 ?? '', line2: a.line2, city: a.city ?? '', state: a.state ?? '', zip: a.zip ?? '', country: a.country ?? '' } : null;

async function importIifCustomers(ctx: ServiceContext, counts: ImportCounts, rows: IIFCustomer[]) {
  const existing = await ctx.db
    .select({ id: customersTable.id, displayName: customersTable.displayName, parentId: customersTable.parentId, taxRateId: customersTable.taxRateId })
    .from(customersTable)
    .where(eq(customersTable.companyId, ctx.companyId));
  /** Customers already in the books that have no sales tax rate. */
  const withoutRate = new Set(existing.filter((c) => !c.taxRateId).map((c) => c.id));
  // By display name and full "Customer:Job" path: a job set up in Ironbooks ("Job 1" under "Acme
  // Corp") is the file's "Acme Corp:Job 1", not a new customer.
  const index = customerKeyIndex(existing);
  const idByName = { get: (n: string) => index.get(customerKey(n)), has: (n: string) => index.has(customerKey(n)), set: (n: string, id: string) => index.set(customerKey(n), id) };
  const ctypes = await typeIdMap(ctx, 'customer');
  const levels = await nameMap(ctx, priceLevels);
  const lists = await L.listIdMaps(ctx);
  const rates = await nameMap(ctx, taxRates);
  const jobRows = await ctx.db
    .select({ name: jobsTable.name, customerId: jobsTable.customerId })
    .from(jobsTable)
    .where(eq(jobsTable.companyId, ctx.companyId));
  const jobKeys = new Set(jobRows.map((j) => `${j.customerId}|${j.name.toLowerCase()}`));

  const sorted = [...rows].sort((a, b) => a.name.split(':').length - b.name.split(':').length);
  for (const cust of sorted) {
    const displayName = cust.name.split(':').map((s) => s.trim()).filter(Boolean).join(':');
    if (!displayName) {
      counts.skipped++;
      counts.issues.push({ entity: 'customer', name: '(blank)', reason: 'validation', message: 'Customer row has no name.' });
      continue;
    }
    if (idByName.has(displayName.toLowerCase())) {
      counts.skipped++;
      counts.issues.push({ entity: 'customer', name: displayName, reason: 'duplicate', message: `Customer "${displayName}" already exists.` });
      // Books an earlier version imported hold the customer without its sales tax rate (the
      // rate did not exist yet when the customer was read). The file names it, the rate is there
      // now, and the customer has none: link it. A rate the person chose is never replaced.
      const id = idByName.get(displayName.toLowerCase());
      const rateId = cust.taxItem ? rates.get(cust.taxItem.toLowerCase()) : undefined;
      if (id && rateId && withoutRate.has(id)) {
        await ctx.db.update(customersTable).set({ taxRateId: rateId, updatedAt: new Date() }).where(eq(customersTable.id, id));
        await writeAudit(ctx, { action: 'update', entityType: 'customer', entityId: id, newValues: { taxRateId: rateId } });
        withoutRate.delete(id);
        counts.issues.push({
          entity: 'customer',
          name: displayName,
          reason: 'note',
          message: `It had no sales tax rate: it now has "${cust.taxItem}", the tax item this file gives it.`,
        });
      }
      continue;
    }

    // Parent customer for "Customer:Job" (created on the fly when the file lacks it).
    const segs = displayName.split(':');
    let parentId: string | null = null;
    let parentProblem: string | null = null;
    for (let i = 1; i < segs.length && !parentProblem; i++) {
      const pName = segs.slice(0, i).join(':');
      let pid = idByName.get(pName.toLowerCase());
      if (!pid) {
        try {
          const p = await createCustomer(ctx, { displayName: pName, parentId });
          pid = p.id;
          idByName.set(pName.toLowerCase(), pid);
          counts.customers++;
        } catch (caught) {
          const err = importRowError(caught);
          if (err?.code !== 'VALIDATION') throw caught;
          parentProblem = `Its parent "${pName}" could not be created: ${err.message}`;
          break;
        }
      }
      parentId = pid;
    }
    if (parentProblem) {
      counts.skipped++;
      counts.issues.push({ entity: 'customer', name: displayName, reason: 'validation', message: parentProblem });
      continue;
    }

    const fields: Record<string, string> = { ...(cust.fields ?? {}) };
    let taxRateId: string | null = null;
    if (cust.taxItem) {
      taxRateId = rates.get(cust.taxItem.toLowerCase()) ?? null;
      if (!taxRateId) fields['Tax Item'] = cust.taxItem;
    }
    const limit = cust.creditLimit ? parseIifAmount(cust.creditLimit) : null;

    try {
      const row = await createCustomer(ctx, {
        displayName,
        companyName: cust.companyName ?? null,
        email: cust.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cust.email) ? cust.email : null,
        phone: cust.phone ?? null,
        billingAddress: cust.billing ? toCustomerAddress(cust.billing) : null,
        shippingAddress: cust.shipping ? toCustomerAddress(cust.shipping) : null,
        terms: normalizeTerms(cust.terms) ?? undefined,
        creditLimit: limit,
        taxable: cust.taxable ?? true,
        taxRateId,
        parentId,
        notes: cust.notes ?? null,
      });
      if (cust.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cust.email)) fields['Email (as in QuickBooks)'] = cust.email;
      idByName.set(displayName.toLowerCase(), row.id);
      counts.customers++;

      // Columns createCustomer does not take: type, price level, inactive flag, custom fields.
      const patch: Partial<typeof customersTable.$inferInsert> = {};
      if (cust.customerType) {
        const id = ctypes.get(normPath(cust.customerType));
        if (id) patch.customerTypeId = id;
        else fields['Customer Type'] = cust.customerType;
      }
      if (cust.priceLevel) {
        const id = levels.get(cust.priceLevel.toLowerCase());
        if (id) patch.priceLevelId = id;
        else fields['Price Level'] = cust.priceLevel;
      }
      // Terms / Sales Tax Code list entries (imported from TERMS / SALESTAXCODE sections or
      // already on the lists): link the real entries, as QuickBooks does.
      const termsId = cust.terms ? lists.termsByName.get(cust.terms.toLowerCase()) : undefined;
      if (termsId) {
        patch.termsId = termsId;
      }
      if (cust.salesTaxCode) {
        const code = lists.taxCodeByCode.get(cust.salesTaxCode.toLowerCase());
        if (code) {
          patch.salesTaxCodeId = code.id;
          patch.taxable = code.taxable;
          delete fields['Sales Tax Code'];
        }
      }
      if (cust.hidden) patch.isActive = false;
      const resaleNum = opt(cust.raw?.RESALENUM);
      if (resaleNum) patch.resaleNumber = resaleNum.slice(0, 50);
      if (Object.keys(fields).length) patch.customFields = fields;
      if (Object.keys(patch).length) {
        await ctx.db.update(customersTable).set({ ...patch, updatedAt: new Date() }).where(eq(customersTable.id, row.id));
        await writeAudit(ctx, { action: 'update', entityType: 'customer', entityId: row.id, newValues: patch });
      }

      // A job (sub-customer) also becomes a job for job costing under its parent.
      if (parentId) {
        const leaf = segs[segs.length - 1];
        const key = `${parentId}|${leaf.toLowerCase()}`;
        if (!jobKeys.has(key)) {
          try {
            const rawStatus = (cust.raw?.JOBSTATUS ?? '').trim().toLowerCase();
            const jobStatus =
              rawStatus === 'closed' || rawStatus === 'completed'
                ? 'completed'
                : rawStatus === 'not awarded' || rawStatus === 'cancelled' || rawStatus === 'canceled'
                  ? 'cancelled'
                  : rawStatus === 'pending' || rawStatus === 'on hold'
                    ? 'on_hold'
                    : 'in_progress';
            const job = await createJob(ctx, {
              customerId: parentId,
              name: leaf,
              startDate: parseIifDate(cust.raw?.JOBSTART) ?? null,
              endDate: parseIifDate(cust.raw?.JOBEND) ?? null,
            });
            const jobPatch: Partial<typeof jobsTable.$inferInsert> = {};
            if (jobStatus !== 'in_progress') jobPatch.status = jobStatus;
            if (cust.hidden) jobPatch.isActive = false;
            if (Object.keys(jobPatch).length) {
              await ctx.db.update(jobsTable).set(jobPatch).where(eq(jobsTable.id, job.id));
            }
            jobKeys.add(key);
            counts.jobs++;
            const jobTypeName = cust.raw?.JOBTYPE?.trim();
            const jobTypeId = jobTypeName ? lists.jobTypeByName.get(jobTypeName.split(':').pop()!.trim().toLowerCase()) : undefined;
            if (jobTypeId) await assignJobType(ctx, job.id, jobTypeId);
          } catch (caught) {
            const err = importRowError(caught) ?? caught;
            if (err instanceof ServiceError && err.code === 'VALIDATION') {
              counts.issues.push({ entity: 'job', name: displayName, reason: 'validation', message: err.message });
            } else throw err;
          }
        }
      }
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        counts.skipped++;
        counts.issues.push({ entity: 'customer', name: displayName, reason: 'validation', message: err.message });
      } else {
        throw err;
      }
    }
  }
}

async function importIifVendors(ctx: ServiceContext, counts: ImportCounts, rows: IIFVendor[]) {
  const vtypes = await typeIdMap(ctx, 'vendor');
  const lists = await L.listIdMaps(ctx);
  const existingVendors = await ctx.db
    .select({ displayName: vendorsTable.displayName })
    .from(vendorsTable)
    .where(eq(vendorsTable.companyId, ctx.companyId));
  const seenVendorNames = new Set(existingVendors.map((v) => v.displayName.trim().toLowerCase()));
  for (const vend of rows) {
    const displayName = vend.name.trim();
    if (!displayName) {
      counts.skipped++;
      counts.issues.push({ entity: 'vendor', name: '(blank)', reason: 'validation', message: 'Vendor row has no name.' });
      continue;
    }
    if (seenVendorNames.has(displayName.toLowerCase())) {
      counts.skipped++;
      counts.issues.push({ entity: 'vendor', name: displayName, reason: 'duplicate', message: `Vendor "${displayName}" already exists.` });
      continue;
    }
    const a = vend.address;
    const fields: Record<string, string> = { ...(vend.fields ?? {}) };
    const emailOk = !vend.email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(vend.email);
    if (!emailOk) fields['Email (as in QuickBooks)'] = vend.email!;
    try {
      const row = await createVendor(ctx, {
        displayName,
        companyName: vend.companyName ?? null,
        email: emailOk ? vend.email ?? null : null,
        phone: vend.phone ?? null,
        address: a
          ? Object.fromEntries(
              Object.entries({ street: a.line1, line2: a.line2, city: a.city, state: a.state, zip: a.zip, country: a.country })
                .map(([k, v]) => [k, v ?? '']),
            )
          : null,
        terms: normalizeTerms(vend.terms) ?? undefined,
        is1099: !!vend.is1099,
        taxId: vend.taxId ?? null,
        notes: vend.notes ?? null,
      });
      seenVendorNames.add(displayName.toLowerCase());
      counts.vendors++;
      const patch: Partial<typeof vendorsTable.$inferInsert> = {};
      if (vend.vendorType) {
        const id = vtypes.get(normPath(vend.vendorType));
        if (id) patch.vendorTypeId = id;
        else fields['Vendor Type'] = vend.vendorType;
      }
      const vTermsId = vend.terms ? lists.termsByName.get(vend.terms.toLowerCase()) : undefined;
      if (vTermsId) {
        patch.termsId = vTermsId;
      }
      const printAs = opt(vend.raw?.PRINTAS);
      if (printAs) patch.printOnCheckAs = printAs.slice(0, 255);
      const acctNum = opt(vend.raw?.ACCNUM) ?? opt(vend.raw?.ACCOUNTNUMBER);
      if (acctNum) patch.accountNumber = acctNum.slice(0, 100);
      if (vend.hidden) patch.isActive = false;
      if (Object.keys(fields).length) patch.customFields = fields;
      if (Object.keys(patch).length) {
        await ctx.db.update(vendorsTable).set({ ...patch, updatedAt: new Date() }).where(eq(vendorsTable.id, row.id));
        await writeAudit(ctx, { action: 'update', entityType: 'vendor', entityId: row.id, newValues: patch });
      }
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        counts.skipped++;
        counts.issues.push({ entity: 'vendor', name: displayName, reason: 'validation', message: err.message });
      } else {
        throw err;
      }
    }
  }
}

/** Split a QB employee name ("Last, First" or "First Last"). */
export function splitEmployeeName(raw: string): { firstName: string; lastName: string } {
  if (raw.includes(',')) {
    const [last, first] = raw.split(',').map((s) => s.trim());
    return { firstName: first || last, lastName: last };
  }
  const parts = raw.trim().split(/\s+/);
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') || parts[0] };
}

async function importIifEmployees(ctx: ServiceContext, counts: ImportCounts, rows: IIFEmployee[]) {
  for (const emp of rows) {
    const raw = emp.name.trim();
    if (!raw && !emp.firstName) continue;
    const split = splitEmployeeName(raw || `${emp.firstName ?? ''} ${emp.lastName ?? ''}`);
    const firstName = emp.firstName ?? split.firstName;
    const lastName = emp.lastName ?? split.lastName;

    const existing = await ctx.db
      .select({ id: employeesTable.id })
      .from(employeesTable)
      .where(
        and(
          eq(employeesTable.companyId, ctx.companyId),
          eq(employeesTable.firstName, firstName),
          eq(employeesTable.lastName, lastName),
        ),
      );
    if (existing.length) {
      counts.skipped++;
      counts.issues.push({ entity: 'employee', name: raw, reason: 'duplicate', message: `Employee "${firstName} ${lastName}" already exists.` });
      continue;
    }

    const payTypeRaw = (emp.payType ?? '').toLowerCase();
    const payType = /sal/.test(payTypeRaw) ? 'salary' : /comm/.test(payTypeRaw) ? 'commission' : 'hourly';
    const rate = emp.payRate ? parseIifAmount(emp.payRate) : null;
    try {
      const row = await createEmployee(ctx, {
        firstName,
        lastName,
        email: emp.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emp.email) ? emp.email : null,
        payType,
        payRate: rate && Money.gte(rate, 0) ? rate : 0,
      });
      counts.employees++;

      // Everything createEmployee does not take goes through updateEmployee, which
      // normalizes the SSN and masks it in the audit trail (never logged in full).
      const w4: Record<string, unknown> = {};
      if (emp.filingStatus) {
        const fs = emp.filingStatus.toLowerCase();
        w4.filingStatus = /head/.test(fs) ? 'head_of_household' : /married/.test(fs) && !/separ/.test(fs) ? 'married' : 'single';
      }
      if (emp.allowances && Number.isFinite(Number(emp.allowances))) {
        w4.allowances = Number(emp.allowances);
        w4.formYear = 2019; // allowances only exist on pre-2020 W-4s
      }
      if (emp.extraWithholding) {
        const x = parseIifAmount(emp.extraWithholding);
        if (x) w4.extraWithholding = x;
      }
      if (emp.state && /^[A-Za-z]{2}$/.test(emp.state)) w4.state = emp.state.toUpperCase();
      const ssnDigits = (emp.ssn ?? '').replace(/\D/g, '');
      const hire = parseIifDate(emp.hireDate);
      const release = parseIifDate(emp.releaseDate);
      try {
        await updateEmployee(ctx, row.id, {
          ...(ssnDigits.length === 9 ? { ssn: ssnDigits } : {}),
          ...(emp.address ? { address: emp.address as Record<string, unknown> } : {}),
          ...(Object.keys(w4).length ? { w4 } : {}),
          ...(emp.phone ? { phone: emp.phone } : {}),
          ...(hire ? { hireDate: hire } : {}),
          ...(release ? { releaseDate: release } : {}),
          ...(emp.hidden ? { isActive: false } : {}),
        });
      } catch (caught) {
        const err = importRowError(caught) ?? caught;
        if (err instanceof ServiceError && err.code === 'VALIDATION') {
          counts.issues.push({ entity: 'employee', name: raw, reason: 'validation', message: `Imported, but some details were not saved: ${err.message}` });
        } else throw err;
      }
      if (emp.ssn && ssnDigits.length !== 9) {
        counts.issues.push({ entity: 'employee', name: raw, reason: 'validation', message: 'The SSN in the file is not 9 digits and was not saved.' });
      }
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        counts.skipped++;
        counts.issues.push({ entity: 'employee', name: raw, reason: 'validation', message: err.message });
      } else {
        throw err;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

/**
 * Map a QuickBooks INVITEMTYPE / CSV type value to our item type enum.
 *
 * QuickBooks Desktop's IIF codes: INVENTORY = Inventory Part, PART = NON-inventory Part,
 * ASSEMBLY = Inventory Assembly. Older Ironbooks exports wrote inventory items as PART, so a PART
 * row that carries inventory data (an asset account, a quantity on hand or a stock value — pass
 * them in `stock`) is still read as an inventory item.
 */
export function mapIifItemType(
  raw: string | undefined,
  stock?: { assetAccount?: string | null; quantityOnHand?: string | null; totalValue?: string | null },
): ItemType {
  const k = (raw ?? '').trim().toUpperCase().replace(/[\s_-]/g, '');
  if (!k) return 'service';
  if (k === 'SERVICE' || k === 'SERV') return 'service';
  if (k === 'BUNDLE' || k === 'GROUP' || k === 'GRP' || k === 'ITEMGROUP') return 'bundle';
  if (k === 'OTHC' || k === 'OTHERCHARGE' || k === 'OTHCHG') return 'other_charge';
  if (k === 'DISC' || k === 'DISCOUNT') return 'discount';
  if (k === 'PMT' || k === 'PAYMENT') return 'payment';
  if (k === 'SUBT' || k === 'SUBTOTAL') return 'subtotal';
  if (k === 'STAX' || k === 'COMPTAX' || k === 'SALESTAX' || k === 'SALESTAXITEM' || k === 'SALESTAXGROUP' || k === 'TAXGROUP') {
    return 'sales_tax';
  }
  if (k.startsWith('NONINV') || k === 'NONINVENTORY') return 'non_inventory';
  if (k === 'PART') {
    const nonZero = (v: string | null | undefined) => {
      const a = parseIifAmount(v ?? undefined);
      return !!a && !Money.isZero(a);
    };
    return stock && (stock.assetAccount?.trim() || nonZero(stock.quantityOnHand) || nonZero(stock.totalValue))
      ? 'inventory'
      : 'non_inventory';
  }
  if (
    k === 'INVPART' || k === 'INVENTORY' || k === 'INVENTORYPART' || k === 'STOCK' ||
    k === 'ASSEMBLY' || k === 'INVASSY' || k === 'INVENTORYASSEMBLY' || k === 'ASSY' || k === 'INVASSEMBLY'
  ) {
    return 'inventory';
  }
  return 'non_inventory';
}

/** "8.25%" → 8.25 (percent), else null. */
function percentOf(raw: string | undefined): string | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*%\s*$/.exec(raw ?? '');
  return m ? m[1] : null;
}

/**
 * The tax agency a sales tax item's TAXVEND names: the agency of that name (case aside), else a
 * new one. A new one gets the item's ACCNT (in QuickBooks, the liability account the item's tax
 * goes to) as its liability account, the project owner's choice for imported agencies: nothing
 * posts there, but the Sales Tax Liability report and Pay Sales Tax then count
 * that account's entries too (salesTax.ts updateTaxAgency), as a converted file's tax sits in it.
 * An agency already in the books keeps the account it has. An item's account that is not in the
 * books is left out quietly: the item's own import already says so. An inactive agency is not
 * given to a new assignment (salesTax.ts assertTaxAgencyActive): the rate gets none, and a note
 * says why. Returns null when no agency is given.
 */
async function taxAgencyFinder(ctx: ServiceContext, counts: ImportCounts, lookup: AccountLookup) {
  const byName = new Map((await listTaxAgencies(ctx)).map((a) => [a.name.trim().toLowerCase(), a] as const));
  /** Agencies this import added: only those take an item's account. */
  const added = new Set<string>();
  // Sales Tax Payable is in the report whatever the agency names, so naming it is never left out.
  const salesTaxPayableId = await systemAccountIdOrNull(ctx, 'sales_tax_payable');
  /** The agency's liability account after the item's ACCNT is looked at (unchanged unless set). */
  const giveAccount = async (
    itemName: string,
    agency: { id: string; name: string; liabilityAccountId: string | null },
    accountRef: string,
  ): Promise<string | null> => {
    const acct = resolveAccount(lookup, accountRef);
    if (!acct || acct.type !== 'liability' || acct.id === agency.liabilityAccountId) return agency.liabilityAccountId;
    if (added.has(agency.id) && !agency.liabilityAccountId) {
      try {
        return (await updateTaxAgency(ctx, agency.id, { liabilityAccountId: acct.id })).liabilityAccountId;
      } catch (caught) {
        const err = importRowError(caught) ?? caught;
        if (!(err instanceof ServiceError && err.code === 'VALIDATION')) throw err;
        counts.issues.push({
          entity: 'item',
          name: itemName,
          reason: 'note',
          message: `Its account "${accountRef}" was not made the liability account of its tax agency "${agency.name}": ${err.message}`,
        });
        return agency.liabilityAccountId;
      }
    }
    if (acct.id !== salesTaxPayableId) {
      counts.issues.push({
        entity: 'item',
        name: itemName,
        reason: 'note',
        message: `Its tax agency "${agency.name}" ${added.has(agency.id) ? 'was given the account of an item above it in this file' : 'was already in the books'}, so this item's account "${accountRef}" is not the agency's liability account, and the Sales Tax Liability report does not count it. If the agency's tax is kept in that account, set it as the agency's liability account under Sales tax items.`,
      });
    }
    return agency.liabilityAccountId;
  };
  return async (itemName: string, agencyName: string, accountRef = ''): Promise<string | null> => {
    const key = agencyName.trim().toLowerCase();
    let agency = byName.get(key);
    if (!agency) {
      try {
        agency = await createTaxAgency(ctx, { name: agencyName.trim() });
      } catch (caught) {
        const err = importRowError(caught) ?? caught;
        if (err instanceof ServiceError && err.code === 'VALIDATION') {
          counts.issues.push({
            entity: 'item',
            name: itemName,
            reason: 'note',
            message: `Its tax agency "${agencyName}" was not added: ${err.message} Its sales tax rate has no agency; set it under Sales tax items.`,
          });
          return null;
        }
        throw err;
      }
      added.add(agency.id);
      byName.set(key, agency);
    }
    if (!agency.isActive) {
      counts.issues.push({
        entity: 'item',
        name: itemName,
        reason: 'note',
        message: `Its tax agency "${agency.name}" is inactive, so its sales tax rate was given no agency. Make the agency active again on the Sales tax items list, then set it on this item.`,
      });
      return null;
    }
    if (accountRef.trim()) {
      const liabilityAccountId = await giveAccount(itemName, agency, accountRef);
      if (liabilityAccountId !== agency.liabilityAccountId) byName.set(key, { ...agency, liabilityAccountId });
    }
    return agency.id;
  };
}

/**
 * A sales tax item is also a sales tax RATE, so invoices can charge it. QuickBooks writes a
 * single sales tax item as COMPTAX and a sales tax group as STAX (Intuit's IIF reference); only
 * STAX rows got a rate, so the ordinary items had none.
 *
 * A sales tax group in QuickBooks' own export has no percentage of its own: its row is followed
 * by one row per member, up to ENDTAX (parseIIF, `taxGroupMembers`). It becomes a combined rate
 * named after the group, with one component per member at the member's rate, so its rate is the
 * sum of its members'. A member's rate is the one in the books: its own row earlier in the file
 * has just made it, or an earlier import did. When a member has no rate there, nothing is
 * guessed: the group gets no rate and a note names the member. A STAX row that carries its own
 * percentage (older and hand-made files, which list no members) is one plain rate at that
 * percentage, as before.
 *
 * Runs before the customers are read: a customer's TAXITEM names its rate, and one file brings
 * both lists (the rate was made with the items, after the customers, so the customers of the
 * same file never got it). It does not wait for the item to be new either: books an earlier
 * version imported hold the item without its rate, and importing the file again adds it.
 *
 * Each rate is paid to the tax agency its row names in TAXVEND (QuickBooks writes there the
 * vendor the tax is paid to). Left out, every imported rate had no agency, and its tax showed
 * under no agency on the Sales Tax Liability report and in Pay Sales Tax. A rate already in the
 * books with no agency gets the file's the same way; one with an agency keeps it. A group's parts
 * then carry their member's agency (below). An agency this import adds takes the item's ACCNT as
 * its liability account (taxAgencyFinder).
 *
 * Returns `explained`, the groups (lowercase names) it has already said got no rate, and why; and
 * `groupPercent`, the percentage of each group it made a combined rate for (lowercase name →
 * "7.75"), which the group's item is given as a single tax item is given its own (importIifItems).
 */
async function importIifTaxRates(
  ctx: ServiceContext,
  counts: ImportCounts,
  rows: IIFItem[],
  groupMembers: IIFTaxGroupMember[],
  lookup: AccountLookup,
): Promise<{ explained: Set<string>; groupPercent: Map<string, string> }> {
  const explained = new Set<string>();
  const groupPercent = new Map<string, string>();
  const done = { explained, groupPercent };
  if (!groupMembers.length && !rows.some((item) => percentOf(item.price))) return done;
  const rates = await nameMap(ctx, taxRates);
  const agencyFor = await taxAgencyFinder(ctx, counts, lookup);
  // Rates in the books with no agency (a combined rate is left out: its parts carry the agencies).
  const combined = new Set(
    (await ctx.db.selectDistinct({ id: taxRateComponents.taxRateId }).from(taxRateComponents).where(eq(taxRateComponents.companyId, ctx.companyId))).map((r) => r.id),
  );
  const noAgency = new Map(
    (await ctx.db.select({ id: taxRates.id, name: taxRates.name, agencyId: taxRates.agencyId }).from(taxRates).where(eq(taxRates.companyId, ctx.companyId)))
      .filter((r) => !r.agencyId && !combined.has(r.id))
      .map((r) => [r.name.toLowerCase(), r.id] as const),
  );
  /** New rates whose row names no agency: one note lists them. */
  const unnamed: string[] = [];
  for (const item of rows) {
    const pct = percentOf(item.price);
    if (!pct || mapIifItemType(item.itemType, item) !== 'sales_tax') continue;
    const agencyName = item.raw?.TAXVEND?.trim() ?? '';
    const key = item.name.toLowerCase();
    if (rates.has(key)) {
      const id = noAgency.get(key);
      if (!id || !agencyName) continue;
      const agencyId = await agencyFor(item.name, agencyName, item.incomeAccount);
      if (!agencyId) continue;
      try {
        await updateTaxRate(ctx, id, { agencyId });
        noAgency.delete(key);
        counts.issues.push({
          entity: 'item',
          name: item.name,
          reason: 'note',
          message: `Its sales tax rate had no tax agency: it is now paid to "${agencyName}", the agency this file names.`,
        });
      } catch (caught) {
        const err = importRowError(caught) ?? caught;
        if (err instanceof ServiceError && err.code === 'VALIDATION') {
          counts.issues.push({ entity: 'item', name: item.name, reason: 'validation', message: `Tax agency not set: ${err.message}` });
        } else throw err;
      }
      continue;
    }
    const agencyId = agencyName ? await agencyFor(item.name, agencyName, item.incomeAccount) : null;
    try {
      const r = await createTaxRate(ctx, { name: item.name, rate: Money.of(pct).dividedBy(100).toFixed(6), agencyId });
      rates.set(key, r.id);
      if (!agencyName) unnamed.push(item.name);
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        counts.issues.push({ entity: 'item', name: item.name, reason: 'validation', message: `Tax rate not created: ${err.message}` });
      } else throw err;
    }
  }
  if (unnamed.length) {
    const names = unnamed.slice(0, 10).map((n) => `"${n}"`).join(', ') + (unnamed.length > 10 ? ` and ${unnamed.length - 10} more` : '');
    counts.issues.push({
      entity: 'list',
      name: 'Sales tax agencies',
      reason: 'note',
      message:
        unnamed.length === 1
          ? `This file names no tax agency for the sales tax item ${names}, so its rate was added without one. Set the agency it is paid to under Sales tax items.`
          : `This file names no tax agency for the sales tax items ${names}, so their rates were added without one. Set the agency each is paid to under Sales tax items.`,
    });
  }
  if (!groupMembers.length) return done;

  // ---- Sales tax groups with their members ----
  const membersOf = new Map<string, string[]>();
  for (const m of groupMembers) {
    const list = membersOf.get(m.group) ?? [];
    list.push(m.member);
    membersOf.set(m.group, list);
  }
  // Every rate in the books now, the ones made just above included. Each with its agency: a
  // member's share of the group's tax is owed to the member's agency, so the component carries
  // it (left out, the by-agency report showed that share under no agency).
  const inBooks = new Map(
    (
      await ctx.db
        .select({ name: taxRates.name, rate: taxRates.rate, agencyId: taxRates.agencyId })
        .from(taxRates)
        .where(eq(taxRates.companyId, ctx.companyId))
    ).map((r) => [r.name.toLowerCase(), r] as const),
  );
  // A group whose own row carries a percentage is the plain rate made above, whatever follows it.
  const ownPercentage = new Set(rows.filter((item) => percentOf(item.price)).map((item) => item.name.trim().toLowerCase()));
  for (const [group, members] of membersOf) {
    // A rate with the group's name is already there (this file imported before, or the person
    // made it): it is left as it is, and never made a second time.
    if (rates.has(group.trim().toLowerCase()) || ownPercentage.has(group.trim().toLowerCase())) continue;
    const components: Array<{ name: string; rate: string; agencyId: string | null }> = [];
    const missing: string[] = [];
    for (const member of members) {
      const rate = inBooks.get(member.trim().toLowerCase());
      if (rate) components.push({ name: rate.name, rate: rate.rate, agencyId: rate.agencyId });
      else missing.push(member);
    }
    if (missing.length) {
      explained.add(group.trim().toLowerCase());
      const names = missing.map((m) => `"${m}"`).join(', ');
      counts.issues.push({
        entity: 'item',
        name: group,
        reason: 'note',
        message:
          missing.length > 1
            ? `No sales tax rate was created for this group: its members ${names} have no sales tax rate in this file or in the books. Give them their rates under Sales tax items and import this file again, or add the group there yourself.`
            : `No sales tax rate was created for this group: its member ${names} has no sales tax rate in this file or in the books. Give ${names} its rate under Sales tax items and import this file again, or add the group there yourself.`,
      });
      continue;
    }
    const total = components.reduce((sum, c) => sum.plus(Money.of(c.rate)), Money.zero());
    try {
      // The rate and its components together, or neither.
      const id = await inTransaction(ctx, async (tx) => {
        const r = await createTaxRate(tx, { name: group, rate: total.toFixed(6) });
        await setComponents(tx, r.id, components);
        return r.id;
      });
      rates.set(group.trim().toLowerCase(), id);
      groupPercent.set(group.trim().toLowerCase(), total.times(100).toString());
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        explained.add(group.trim().toLowerCase());
        counts.issues.push({ entity: 'item', name: group, reason: 'validation', message: `Tax rate not created: ${err.message}` });
      } else throw err;
    }
  }
  return done;
}

async function importIifItems(
  ctx: ServiceContext,
  counts: ImportCounts,
  lookup: AccountLookup,
  rows: IIFItem[],
  components: IIFItemComponent[],
  openingOpts: {
    obDate: Date;
    carriedAccountIds: Set<string>;
    awaitedAccountIds?: Set<string>;
    postStock?: boolean;
    /** Sales tax groups (lowercase names) importIifTaxRates already said got no rate, and why. */
    taxGroupsExplained?: Set<string>;
    /** The percentage of each sales tax group importIifTaxRates made a combined rate for. */
    taxGroupPercent?: Map<string, string>;
  } = { obDate: new Date(), carriedAccountIds: new Set() },
) {
  const rates = await nameMap(ctx, taxRates);
  const vendorRows = await ctx.db
    .select({ id: vendorsTable.id, displayName: vendorsTable.displayName })
    .from(vendorsTable)
    .where(eq(vendorsTable.companyId, ctx.companyId));
  const vendorByName = new Map(vendorRows.map((v) => [v.displayName.trim().toLowerCase(), v.id]));
  // Items this import created: only they get their components from the file (see below).
  const createdIds = new Set<string>();
  for (const item of rows) {
    const type = mapIifItemType(item.itemType, item);
    // A sales tax group has no percentage on its row: the one its combined rate was just made
    // with is the sum of its members', and its item carries it as a single tax item carries its
    // own. Our IIF export writes a tax item's PRICE from the item, so without it the group went
    // out with no rate.
    const groupPct = type === 'sales_tax' ? openingOpts.taxGroupPercent?.get(item.name.toLowerCase()) ?? null : null;
    const pct = percentOf(item.price) ?? groupPct;
    let salesPrice = pct ? null : parseIifAmount(item.price);
    let purchaseCost = parseIifAmount(item.cost);
    let description = item.desc ?? null;
    // A description our own export wrote already ends with the rate note: it is replaced, not
    // added to (each round trip added another " — Rate: …%").
    if (pct) description = [description?.replace(/\s*—\s*Rate: [^—]*%\s*$/, '') || null, `Rate: ${pct}%`].filter(Boolean).join(' — ');
    let income = item.incomeAccount;
    let cogs = item.cogsAccount;
    let asset = item.assetAccount;
    if (type === 'subtotal') {
      salesPrice = null;
      purchaseCost = null;
      income = cogs = asset = undefined;
    }
    if (type === 'payment') income = cogs = asset = undefined;
    if ((type === 'sales_tax' || type === 'discount') && pct) salesPrice = toAmountString(pct);
    const preferredVendorId = item.preferredVendor
      ? vendorByName.get(item.preferredVendor.trim().toLowerCase()) ?? null
      : null;
    const created = await importItemRow(ctx, counts, lookup, {
      name: item.name,
      type,
      description,
      salesPrice,
      purchaseCost,
      incomeAccountRef: income,
      expenseAccountRef: cogs,
      assetAccountRef: asset,
      taxable: item.taxable,
      inactive: item.hidden,
      reorderPoint: item.reorderPoint ? parseIifAmount(item.reorderPoint) : null,
      preferredVendorId,
      opening: openingFromRow(item.quantityOnHand, item.totalValue, openingUnitCostOf(item.cost, purchaseCost), item.asOf, openingOpts.obDate),
      carriedAccountIds: openingOpts.carriedAccountIds,
      awaitedAccountIds: openingOpts.awaitedAccountIds,
      postOpeningStock: openingOpts.postStock,
      customFields: item.customFields,
    });
    if (created) createdIds.add(created);
    // A group item an earlier version imported is in the books without its rate (the group had
    // none then): it gets what a new one gets. One that has a price is left alone.
    if (!created && groupPct) {
      const [existing] = await ctx.db
        .select({ id: itemsTable.id, type: itemsTable.type, salesPrice: itemsTable.salesPrice, description: itemsTable.description })
        .from(itemsTable)
        .where(and(eq(itemsTable.companyId, ctx.companyId), eq(itemsTable.name, item.name.trim())));
      if (existing && existing.type === 'sales_tax' && existing.salesPrice == null) {
        try {
          await updateItem(ctx, existing.id, {
            salesPrice: toAmountString(groupPct),
            description: /Rate: /.test(existing.description ?? '') ? existing.description : [existing.description, `Rate: ${groupPct}%`].filter(Boolean).join(' — '),
          });
        } catch (caught) {
          const err = importRowError(caught) ?? caught;
          if (err instanceof ServiceError && err.code === 'VALIDATION') {
            counts.issues.push({ entity: 'item', name: item.name, reason: 'validation', message: `Its rate was not written on the item: ${err.message}` });
          } else throw err;
        }
      }
    }
    // Its sales tax rate was made before the customers were read (importIifTaxRates). One with no
    // percentage in the file has none, and the person is told when the item comes in (a group
    // whose member has no rate was told so there, by name).
    if (created && type === 'sales_tax' && !pct && !rates.has(item.name.toLowerCase()) && !openingOpts.taxGroupsExplained?.has(item.name.trim().toLowerCase())) {
      counts.issues.push({
        entity: 'item',
        name: item.name,
        reason: 'note',
        message: 'No sales tax rate was created for it: the file gives it no percentage. Add it under Sales tax items if invoices should charge it.',
      });
    }
  }

  // Group components / assembly BOMs.
  if (!components.length) return;
  const itemRows = await ctx.db
    .select({ id: itemsTable.id, name: itemsTable.name })
    .from(itemsTable)
    .where(eq(itemsTable.companyId, ctx.companyId));
  const idOf = new Map(itemRows.map((r) => [r.name.toLowerCase(), r.id]));
  const byParent = new Map<string, IIFItemComponent[]>();
  for (const c of components) {
    const arr = byParent.get(c.parent) ?? [];
    arr.push(c);
    byParent.set(c.parent, arr);
  }
  // What each assembly or group has in the books now.
  const inBooks = new Map<string, Map<string, string>>();
  const saved = await ctx.db
    .select({ parentId: assemblyComponents.assemblyItemId, componentId: assemblyComponents.componentItemId, quantity: assemblyComponents.quantity })
    .from(assemblyComponents)
    .where(eq(assemblyComponents.companyId, ctx.companyId));
  for (const c of saved) {
    const have = inBooks.get(c.parentId) ?? new Map<string, string>();
    have.set(c.componentId, c.quantity);
    inBooks.set(c.parentId, have);
  }
  for (const [parent, comps] of byParent) {
    const parentId = idOf.get(parent.trim().toLowerCase());
    if (!parentId) {
      counts.issues.push({ entity: 'item', name: parent, reason: 'validation', message: 'Components listed for an item that was not imported.' });
      continue;
    }
    // An assembly or group that was already in the books and HAS components is left as it is:
    // they may have been changed since (importing the same file again put the file's list back
    // over those changes). One with no components gets the file's, like a new one: that is how
    // a list the import refused (a quantity it could not read) is saved once the file is fixed.
    const have = createdIds.has(parentId) ? undefined : inBooks.get(parentId);
    const problems: ImportIssue[] = [];
    const merged = new Map<string, Decimalish>();
    /** Each component's name as the file writes it. */
    const writtenAs = new Map<string, string>();
    let ok = true;
    let unreadable = false;
    for (const c of comps) {
      const cid = idOf.get(c.component.trim().toLowerCase());
      if (!cid) {
        problems.push({ entity: 'item', name: parent, reason: 'validation', message: `Component "${c.component}" was not found.` });
        ok = false;
        continue;
      }
      // A quantity, not money: read as written (0.125 was rounded to 0.13, and 0.004 to nothing).
      // One that is not a number is never taken as 1: the components are not saved at all, so a
      // build cannot run on a made-up quantity.
      const qty = parseQuantityCell(c.quantity);
      if (qty === 'bad') {
        problems.push({
          entity: 'item',
          name: parent,
          reason: 'validation',
          message: `Components not saved: the quantity "${c.quantity}" of component "${c.component}" is not a number.`,
        });
        unreadable = true;
        continue;
      }
      merged.set(cid, (merged.get(cid) ?? Money.zero()).plus(Money.of(qty ?? '1').abs()));
      if (!writtenAs.has(cid)) writtenAs.set(cid, c.component);
    }
    // A component the file gives the quantity 0 (QuickBooks lets a group list a member at 0)
    // cannot be kept: a component needs a quantity above zero. It is not taken as 1, and it does
    // not cost the item its other components (a 0 used to refuse the whole list): at 0 it adds
    // nothing to a sale or a build, so it is left out and named.
    for (const [cid, quantity] of merged) {
      if (unreadable || !quantity.isZero()) continue;
      merged.delete(cid);
      problems.push({
        entity: 'item',
        name: parent,
        reason: 'note',
        message: `Component "${writtenAs.get(cid)}" was left out: its quantity in the file is 0, and a component needs a quantity above zero.`,
      });
    }
    if (have?.size) {
      // Nothing to say when the books already hold exactly the file's list (the usual second
      // import of a file); only a list that differs is worth the person's attention.
      const same =
        ok && !unreadable && merged.size === have.size &&
        [...merged].every(([id, quantity]) => have.has(id) && Money.of(have.get(id)!).eq(quantity.toDecimalPlaces(4)));
      if (!same) {
        counts.issues.push({
          entity: 'item',
          name: parent,
          reason: 'note',
          message: `Components of "${parent}" were not changed: it already has components, and they differ from this file's.`,
        });
      }
      continue;
    }
    for (const p of problems) counts.issues.push(p);
    if (unreadable || !merged.size) continue;
    try {
      await setBom(ctx, parentId, [...merged.entries()].map(([componentItemId, quantity]) => ({ componentItemId, quantity: quantity.toString() })));
      counts.lists.INVITEMCOMP = (counts.lists.INVITEMCOMP ?? 0) + 1;
      if (!ok) {
        counts.issues.push({ entity: 'item', name: parent, reason: 'note', message: 'Imported with the components that were found.' });
      }
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        counts.issues.push({ entity: 'item', name: parent, reason: 'validation', message: `Components not saved: ${err.message}` });
      } else throw err;
    }
  }
}

type Decimalish = ReturnType<typeof Money.zero>;

/** Parsed opening stock of an imported item (G1), or the reason it cannot be read. */
type ImportedOpening = OpeningStockInput | { error: string } | null;

/** Quantity cell -> decimal string (QNTY is not money: no 2-dp rounding); null = blank, 'bad' = not a number. */
function parseQuantityCell(raw: string | undefined): string | null | 'bad' {
  let s = (raw ?? '').trim();
  if (!s) return null;
  // Thousands separators only in the US form: "1,5" (a decimal comma) is not 15.
  if (s.includes(',')) {
    if (!/^\(?-?\d{1,3}(,\d{3})+(\.\d+)?\)?$/.test(s)) return 'bad';
    s = s.replace(/,/g, '');
  }
  const neg = /^\(.*\)$/.test(s);
  const body = neg ? s.slice(1, -1) : s;
  if (!/^-?(\d+(\.\d+)?|\.\d+)$/.test(body)) return 'bad';
  const n = Money.of(body);
  return (neg ? n.negated() : n).toString();
}

/**
 * Unit cost for an item's opening stock (QNTY x COST) from its cost cell, at up to the 4 decimals
 * a stock layer holds. The item's own cost is kept in cents, but working the stock value out from
 * that made 10,000 units at 0.125 worth 1,300.00 instead of 1,250.00. `rounded` is the same cell
 * read as an amount: null stays null, and a cell that reads as an amount but not as a plain
 * number keeps the rounded figure.
 */
function openingUnitCostOf(raw: string | undefined, rounded: string | null): string | null {
  if (rounded === null) return null;
  const exact = parseQuantityCell((raw ?? '').replace(/\$/g, ''));
  if (exact === null || exact === 'bad') return rounded;
  return Money.of(exact).toDecimalPlaces(4).toString();
}

/**
 * Opening stock from quantity / total value / cost / as-of cells (IIF INVITEM or CSV columns).
 * The total value wins over the cost; the as-of date defaults to `defaultAsOf`. Null when there
 * is no (or a zero) quantity.
 */
export function openingFromRow(
  qtyRaw: string | undefined,
  valueRaw: string | undefined,
  unitCost: string | null | undefined,
  asOfRaw: string | undefined,
  defaultAsOf: Date,
): ImportedOpening {
  if (!qtyRaw?.trim()) return null;
  const qty = parseQuantityCell(qtyRaw);
  if (qty === 'bad') return { error: `"${qtyRaw}" is not a number.` };
  if (qty === null || Money.of(qty).isZero()) return null;
  let asOf = defaultAsOf;
  if (asOfRaw?.trim()) {
    const d = parseIifDate(asOfRaw);
    if (!d) return { error: `the as-of date "${asOfRaw}" is not a date.` };
    asOf = d;
  }
  if (valueRaw?.trim()) {
    const v = parseIifAmount(valueRaw);
    if (v === null) return { error: `the total value "${valueRaw}" is not a number.` };
    return { openingQuantity: qty, openingValue: v, openingAsOf: asOf, allowValueRemainder: true };
  }
  if (unitCost != null && unitCost !== '') return { openingQuantity: qty, openingUnitCost: unitCost, openingAsOf: asOf };
  return { error: 'there is no total value and the item has no cost.' };
}

async function importItemRow(
  ctx: ServiceContext,
  counts: ImportCounts,
  lookup: AccountLookup,
  input: {
    name: string;
    sku?: string | null;
    type: ItemType;
    description?: string | null;
    salesPrice?: string | null;
    purchaseCost?: string | null;
    incomeAccountRef?: string;
    expenseAccountRef?: string;
    assetAccountRef?: string;
    taxable?: boolean;
    inactive?: boolean;
    reorderPoint?: string | null;
    preferredVendorId?: string | null;
    /** G1: opening quantity on hand / value / as-of (inventory items). */
    opening?: ImportedOpening;
    /** Inventory asset accounts whose balance the same import already carries (no double count). */
    carriedAccountIds?: Set<string>;
    /** Of the carried accounts, those whose balance is listed in the file but not in the books yet. */
    awaitedAccountIds?: Set<string>;
    /** False: record the opening stock on the item but post no journal entry (ImportIifOptions.postOpeningStock). */
    postOpeningStock?: boolean;
    /** Item custom-field values ({ label: value }). */
    customFields?: Record<string, string>;
  },
): Promise<string | null> {
  const name = input.name.trim();
  if (!name) {
    counts.skipped++;
    counts.issues.push({ entity: 'item', name: '(blank)', reason: 'validation', message: 'Item row has no name.' });
    return null;
  }

  const existing = await ctx.db
    .select({ id: itemsTable.id })
    .from(itemsTable)
    .where(and(eq(itemsTable.companyId, ctx.companyId), eq(itemsTable.name, name)));
  if (existing.length) {
    counts.skipped++;
    counts.issues.push({ entity: 'item', name, reason: 'duplicate', message: `Item "${name}" already exists.` });
    return null;
  }

  // Resolve account links by path/name/code; only attach when the type matches what
  // createItem expects, otherwise import the item WITHOUT the link + an issue.
  const resolveLink = (
    ref: string | undefined,
    expectedType: string | string[],
    label: string,
    /** Account types that are left off the item without a warning (nothing is wrong with them). */
    quietTypes: string[] = [],
  ): string | null => {
    if (!ref?.trim()) return null;
    const r = resolveAccountRef(lookup, ref);
    const types = Array.isArray(expectedType) ? expectedType : [expectedType];
    if (r && !('ambiguous' in r && r.ambiguous) && types.includes((r as AccountRef).type)) return (r as AccountRef).id;
    if (r && !('ambiguous' in r && r.ambiguous) && quietTypes.includes((r as AccountRef).type)) return null;
    counts.issues.push({
      entity: 'item',
      name,
      reason: r && 'ambiguous' in r && r.ambiguous ? 'ambiguous-account' : 'unmatched-account',
      message:
        r && 'ambiguous' in r && r.ambiguous
          ? `${label} account "${ref}" matches more than one account — link skipped.`
          : r
            ? `${label} account "${ref}" is not a ${types.join('/')} account — link skipped.`
            : `${label} account "${ref}" was not found — link skipped.`,
    });
    return null;
  };

  // An item links a revenue account only (createItem refuses any other type). In QuickBooks a
  // sales tax item's account is its liability account, Sales Tax Payable: that is how the file
  // should be, and the tax posts to Sales Tax Payable through the rate, so it is left off the item
  // without the "is not a revenue account" warning it used to get.
  const incomeAccountId = resolveLink(input.incomeAccountRef, 'revenue', 'Income', input.type === 'sales_tax' ? ['liability'] : []);
  const expenseAccountId = resolveLink(input.expenseAccountRef, 'expense', 'Expense/COGS');
  const assetAccountId = resolveLink(input.assetAccountRef, 'asset', 'Inventory asset');

  const itemInput: CreateItemInput = {
    name,
    sku: input.sku ?? null,
    type: input.type,
    description: input.description ?? null,
    salesPrice: input.salesPrice ?? null,
    purchaseCost: input.purchaseCost ?? null,
    incomeAccountId,
    expenseAccountId,
    assetAccountId,
    ...(input.taxable !== undefined ? { taxable: input.taxable } : {}),
  };

  // G1: opening quantity on hand, posted through the New Item path when it can be.
  let opening: OpeningStockInput | null = null;
  if (input.opening) {
    const skip = (message: string) =>
      counts.issues.push({ entity: 'item', name, reason: 'note', message: `Quantity on hand not imported: ${message}` });
    if (input.type !== 'inventory') skip('only inventory items carry a quantity on hand.');
    else if ('error' in input.opening) skip(input.opening.error);
    else {
      try {
        planOpeningStock(input.opening, input.type);
        opening = input.opening;
      } catch (caught) {
        const err = importRowError(caught) ?? caught;
        if (err instanceof ServiceError && err.code === 'VALIDATION') skip(err.message);
        else throw err;
      }
    }
  }
  // The file already brings in the inventory asset account's balance: create the stock (layer,
  // quantity, average cost) without posting it again.
  // Items without their own asset account stock into the Inventory Asset account by role.
  const assetIdForStock = assetAccountId ?? (await systemAccountIdOrNull(ctx, 'inventory_asset')) ?? lookup.byCode.get('1300')?.id ?? null;
  const balanceCarried = !!opening && !!assetIdForStock && !!input.carriedAccountIds?.has(assetIdForStock);
  // The caller brings every balance in another way (postOpeningStock: false): the same path,
  // for every item.
  const notPosted = !!opening && input.postOpeningStock === false;
  const ledgerCarried = balanceCarried || notPosted;

  try {
    let row: Awaited<ReturnType<typeof createItem>>;
    if (opening) {
      try {
        row = (await createItemWithOpeningStock(ctx, { ...itemInput, ...opening }, { postToLedger: !ledgerCarried })).item;
      } catch (err) {
        // e.g. the as-of date is on or before the closing date: import the item without stock.
        if (!(err instanceof ServiceError) || err.code === 'VALIDATION') throw err;
        counts.issues.push({ entity: 'item', name, reason: 'note', message: `Quantity on hand not imported: ${err.message}` });
        opening = null;
        row = await createItem(ctx, itemInput);
      }
    } else {
      row = await createItem(ctx, itemInput);
    }
    if (opening) {
      const plan = planOpeningStock(opening, input.type);
      const prev = counts.openingStock ?? { items: 0, value: '0.00' };
      counts.openingStock = {
        items: prev.items + 1,
        value: toAmountString(Money.of(prev.value).plus(plan ? plan.value : 0)),
        ...(ledgerCarried || prev.unposted ? { unposted: (prev.unposted ?? 0) + (ledgerCarried ? 1 : 0) } : {}),
      };
      if (ledgerCarried) {
        counts.issues.push({
          entity: 'item',
          name,
          reason: 'note',
          // Each wording is true for its case: the balance is in the books (or this file's own
          // transactions bring it); the file lists it but it was not posted here; or the caller
          // brings every balance another way.
          message: balanceCarried && assetIdForStock && input.awaitedAccountIds?.has(assetIdForStock)
            ? 'Quantity on hand imported without a journal entry: this file lists a QuickBooks balance for the inventory asset account, ' +
              'and that balance was not posted here. It comes in with your General Ledger or Trial Balance import, ' +
              'so posting the stock as well would count it twice. Check that the item values add up to that balance.'
            : balanceCarried
            ? 'Quantity on hand imported without a journal entry: the balance of the inventory asset account is already in the books ' +
              '(this file or your General Ledger import brings it in), so posting the stock again would count it twice. ' +
              'Check that the item values add up to that balance.'
            : 'Quantity on hand imported without a journal entry: the balance of the inventory asset account comes in with your ' +
              'Trial Balance or General Ledger, so posting the stock as well would count it twice. ' +
              'Check that the item values add up to that balance.',
        });
      }
    }
    counts.items++;
    const patch: Partial<typeof itemsTable.$inferInsert> = {};
    if (input.inactive) patch.isActive = false;
    if (input.reorderPoint && input.type === 'inventory') patch.reorderPoint = input.reorderPoint;
    if (input.preferredVendorId) patch.preferredVendorId = input.preferredVendorId;
    if (input.customFields && Object.keys(input.customFields).length) patch.customFields = input.customFields;
    if (Object.keys(patch).length) {
      await ctx.db.update(itemsTable).set({ ...patch, updatedAt: new Date() }).where(eq(itemsTable.id, row.id));
      await writeAudit(ctx, { action: 'update', entityType: 'item', entityId: row.id, newValues: patch });
    }
    return row.id;
  } catch (caught) {
    const err = importRowError(caught) ?? caught;
    if (err instanceof ServiceError && err.code === 'VALIDATION') {
      counts.skipped++;
      counts.issues.push({ entity: 'item', name, reason: 'validation', message: err.message });
      return null;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// IIF transactions — TRNS/SPL blocks posted through the GL engine
// ---------------------------------------------------------------------------

/** Name + code of the bucket that collects auto-created unmatched IIF accounts. */
export const QB_IMPORT_BUCKET = { code: 'QB-IMPORT', name: 'QB Import (review)' } as const;

/**
 * Get-or-create the "QB Import (review)" parent bucket, then get-or-create a child account
 * for an unmatched IIF account name. Created as an expense account so debits/credits land
 * somewhere visible until the user re-files it.
 */
async function ensureBucketAccount(
  ctx: ServiceContext,
  counts: ImportCounts,
  lookup: AccountLookup,
  ref: string,
): Promise<AccountRef | null> {
  let parent = lookup.byCode.get(QB_IMPORT_BUCKET.code) ?? null;
  if (!parent) {
    const created = await createAccount(ctx, {
      code: QB_IMPORT_BUCKET.code,
      name: QB_IMPORT_BUCKET.name,
      type: 'expense' as never,
      subtype: 'operating_expenses',
      description: 'Auto-created bucket for unmatched accounts from QuickBooks IIF import.',
    });
    parent = { id: created.id, type: 'expense', subtype: created.subtype, code: created.code, name: created.name, path: created.name };
    addToLookup(lookup, parent);
  }

  // The account holds the name as written (up to the 255 characters an account name can hold);
  // a name without Latin letters or digits ("Касса", "現金") still gets a stable code. Without
  // these the transaction was skipped (or the whole import stopped on a raw database error),
  // while the open-items step had already applied its A/R / A/P rows to the documents.
  const name = ref.trim().slice(0, 255);
  if (name.length < ref.trim().length) {
    // A re-import of a name longer than an account name can hold: the account an earlier import
    // made for it under the review bucket (its name is the first 255 characters).
    const made = (lookup.byLowerName.get(name.toLowerCase()) ?? []).filter((a) => a.path.startsWith(`${parent!.path}:`));
    if (made.length === 1) {
      lookup.byPath.set(normPath(ref), made[0]);
      return made[0];
    }
  }
  let code = codeFromName(name);
  if (lookup.byCode.has(code)) {
    const free = await findAvailableCode(ctx, code);
    if (!free) return null;
    code = free;
  }
  const created = await createAccount(ctx, {
    code,
    name,
    type: 'expense' as never,
    subtype: 'operating_expenses',
    parentId: parent.id,
    description: `Auto-created by IIF import (unmatched account "${ref}").`,
  });
  const entry: AccountRef = { id: created.id, type: 'expense', subtype: created.subtype, code, name, path: `${parent.path}:${name}` };
  addToLookup(lookup, entry);
  // Later references to the same unmatched name resolve to this account.
  lookup.byPath.set(normPath(ref), entry);
  counts.issues.push({
    entity: 'account',
    name,
    code,
    reason: 'unmatched-account',
    message: `Account "${ref}" was not found — created under "${QB_IMPORT_BUCKET.name}" for review.`,
  });
  return entry;
}

/**
 * The review-bucket account for an IIF account reference that is not in the books, or the reason
 * (a row problem) it cannot be made. Shared by the transaction import and the open-items control
 * rows (collectIifControlRows), so a transaction is posted exactly when its A/R / A/P rows are
 * applied to the open documents. Never throws for a value the database cannot hold.
 */
async function bucketAccountOrProblem(
  ctx: ServiceContext,
  counts: ImportCounts,
  lookup: AccountLookup,
  ref: string,
): Promise<AccountRef | string> {
  try {
    return (await ensureBucketAccount(ctx, counts, lookup, ref || '(no account)')) ?? 'A row has an unresolvable account.';
  } catch (caught) {
    const err = importRowError(caught);
    if (!err) throw caught;
    return `Account "${(ref || '').slice(0, 60)}" could not be created: ${err.message}`;
  }
}

/**
 * Identity of an IIF transaction as versions up to 1.8.12 keyed it (before the occurrence
 * counter): type, number, date, total and the customer / vendor it is for. The name matters: two
 * payments with no DOCNUM on the same day for the same amount from different customers are
 * different money. It says nothing about the accounts.
 */
function iifLegacyKey(txn: IIFTransaction, dateKey: string, totalDebit: string): string {
  const name = iifKeyName(txn).replace(/\s+/g, ' ').toLowerCase();
  return `iif:${txn.type || 'TRNS'}:${txn.num || 'no-num'}:${dateKey}:${totalDebit}${name ? `:${encodeURIComponent(name)}` : ''}`;
}

/** The name a transaction is keyed by: the TRNS row's, else the first row that has one. */
function iifKeyName(txn: IIFTransaction): string {
  return (txn.name?.trim() || (txn.lines.find((l) => l.name && l.name.trim())?.name ?? '')).trim();
}

/** The two keys of an IIF transaction (each before its occurrence counter). */
interface IifKeys {
  /** As versions up to 1.8.12 keyed it (iifLegacyKey). */
  old: string;
  /** What it posts under: the old key, and for a transaction with no number also its rows. */
  post: string;
}

/**
 * Identity of an IIF transaction across imports, worked out from the file alone (never from how
 * an account resolves in the books or whether the ledger accepts the transaction), so it is the
 * same on every import.
 *
 * A transaction WITH a number (DOCNUM) keeps the key every earlier version gave it: the number
 * already tells it apart, and the same check exported again with an account written another way
 * ("81010", "81010 · Checking", "Parent:Sub"), an expense row recoded or a split made into two
 * must stay the one check it is.
 *
 * A transaction with NO number also carries its rows, each non-zero row as "account:amount",
 * sorted and hashed. Without them, the same unnamed 15.00 bank fee on the same day in two bank
 * accounts' files was one key, and the second file's fee was skipped as "already imported".
 *
 * The date goes in as the file wrote it, read month/day/year, whichever way this import read the
 * file. The same check can arrive in a file that shows its dates are day/month/year (another
 * date in it is past the 12th) and in one that does not show it; it must be one transaction both
 * times, or it would post twice. A date that only reads day-first (13/01/2024) goes in as that
 * day; a date or amount that cannot be read at all goes in as written.
 */
function iifKeys(txn: IIFTransaction): IifKeys {
  const written = txn.dateAsWritten ?? txn.date;
  const date = parseIifDate(written) ?? parseIifDate(txn.date);
  let totalDebit = Money.zero();
  const rows: string[] = [];
  for (const l of txn.lines) {
    const amt = parseIifAmount(l.amount);
    if (amt === null) {
      rows.push(`${normPath(l.accnt)}:?${(l.amount ?? '').trim()}`);
      continue;
    }
    if (Money.isZero(amt)) continue; // posts nothing
    if (Money.isPositive(amt)) totalDebit = totalDebit.plus(amt);
    rows.push(`${normPath(l.accnt)}:${amt}`);
  }
  const dateKey = date ? date.toISOString().slice(0, 10) : `?${(written ?? '').trim()}`;
  const old = iifLegacyKey(txn, dateKey, toAmountString(totalDebit));
  if (txn.num) return { old, post: old };
  const hash = createHash('sha256').update(rows.sort().join('\n')).digest('hex').slice(0, 16);
  return { old, post: `${old}:lines=${hash}` };
}

/** A reference whose key carries the rows (iifKeys.post of a transaction with no number). */
const IIF_ROW_KEYED_REF = /^(.*):lines=[0-9a-f]{16}:\d+$/;

/** journal_entries.source_ref is varchar(255). */
const SOURCE_REF_MAX = 255;

/**
 * Source reference for a key: `<key>:<occurrence>`. The earliest versions stored exactly that
 * for their key whenever it fit in the column (a longer one failed with "value too long"), so a
 * reference of 255 characters or less is byte-for-byte what every earlier version stored. Only a
 * reference that does not fit (long DOCNUM / TRNSTYPE, a long or accented "Customer:Job" name)
 * keeps a readable prefix plus a hash of the whole key — still stable across re-imports.
 */
function iifSourceRef(baseKey: string, occurrence: number): string {
  const plain = `${baseKey}:${occurrence}`;
  if (plain.length <= SOURCE_REF_MAX) return plain;
  const tail = `#${createHash('sha256').update(baseKey).digest('hex').slice(0, 32)}:${occurrence}`;
  return `${baseKey.slice(0, SOURCE_REF_MAX - tail.length)}${tail}`;
}

/** One row of a transaction as it will post. */
interface IifRow {
  line: IIFTransactionLine;
  acct: AccountRef;
  /** Signed, to the cent: positive is a debit. */
  amount: string;
}

/** What the checks made before posting found for one transaction. */
interface IifRead {
  date: Date | null;
  /** Why it cannot post, in the words of the import report; null when it can. */
  problem: string | null;
  /** Its non-zero rows (up to the row that stopped it, when one did). */
  rows: IifRow[];
  /** Notes made while reading it (a review account added for it), not yet in the report. */
  notes: ImportIssue[];
}

/**
 * The checks a transaction passes before it can post: date readable, every amount readable,
 * every account one account (an account the books lack gets its review account), two or more
 * non-zero rows, debits equal to credits. One function for the ledger (importIifTransactions)
 * and for the open documents (collectIifControlRows), so a transaction is posted exactly when
 * its A/R / A/P rows are applied to the documents.
 */
async function readIifTransaction(
  ctx: ServiceContext,
  counts: ImportCounts,
  lookup: AccountLookup,
  txn: IIFTransaction,
): Promise<IifRead> {
  const read: IifRead = { date: parseIifDate(txn.date), problem: null, rows: [], notes: [] };
  if (!read.date) {
    read.problem = `Missing or unparseable date "${txn.date ?? ''}".`;
    return read;
  }
  const reportedBefore = counts.issues.length;
  let totalDebit = Money.zero();
  let totalCredit = Money.zero();
  for (const l of txn.lines) {
    const amt = parseIifAmount(l.amount);
    if (amt === null) {
      read.problem = 'A row has an unreadable amount.';
      break;
    }
    if (Money.isZero(amt)) continue;

    const resolved = resolveAccountRef(lookup, l.accnt);
    let acct: AccountRef;
    if (resolved && 'ambiguous' in resolved && resolved.ambiguous) {
      read.problem = `Account "${l.accnt}" matches more than one account (${resolved.candidates.map((c) => c.path).join(', ')}). Use the full "Parent:Sub" name.`;
      break;
    } else if (resolved) {
      acct = resolved as AccountRef;
    } else {
      const made = await bucketAccountOrProblem(ctx, counts, lookup, l.accnt);
      if (typeof made === 'string') {
        read.problem = made;
        break;
      }
      acct = made;
    }
    const abs = toAmountString(Money.abs(amt));
    if (Money.isPositive(amt)) totalDebit = totalDebit.plus(abs);
    else totalCredit = totalCredit.plus(abs);
    read.rows.push({ line: l, acct, amount: Money.isPositive(amt) ? abs : `-${abs}` });
  }
  // Held back so the report keeps its order: these notes go in just before the transaction's own.
  read.notes = counts.issues.splice(reportedBefore);
  if (read.problem) return read;
  if (read.rows.length < 2) {
    read.problem = 'Transaction has fewer than two non-zero lines.';
  } else if (!Money.eq(totalDebit, totalCredit)) {
    read.problem = `Rows do not balance (debits ${toAmountString(totalDebit)} ≠ credits ${toAmountString(totalCredit)}).`;
  }
  return read;
}

/** A journal entry an import posted, as far as the duplicate check needs it. */
interface IifBookEntry {
  id: string;
  ref: string;
  /** The date the entry has now (the person may have corrected it since). */
  date: Date;
  entryNumber: number;
}

/** Where one transaction that passed the checks stands against the books. */
interface IifPlan {
  /** The reference it posts under (not used when `dup` is set). */
  ref: string;
  /** The entry in the books that is this transaction, when an earlier import posted it. */
  dup: IifBookEntry | null;
  /**
   * For a transaction that posts: an entry in the books with the same type, date, amount and
   * name on other accounts. It may be this same transaction, recoded in QuickBooks since it was
   * imported, so the person is told about both.
   */
  similar: IifBookEntry | null;
}

/** The checks and the standing of every transaction of a file, in file order. */
interface IifPrepared {
  reads: IifRead[];
  /** Null for a transaction the checks refused. */
  plans: Array<IifPlan | null>;
}

/**
 * Reads every transaction and decides, once for the whole file, which are already in the books.
 * The ledger and the open documents both work from this one answer.
 */
async function prepareIifTransactions(
  ctx: ServiceContext,
  counts: ImportCounts,
  transactions: IIFTransaction[],
  lookup: AccountLookup,
): Promise<IifPrepared> {
  const reads: IifRead[] = [];
  for (const txn of transactions) reads.push(await readIifTransaction(ctx, counts, lookup, txn));
  return { reads, plans: await planIifTransactions(ctx, transactions, reads) };
}

const IIF_QUERY_CHUNK = 500;

/** The entries in the books under any of these source references (the first posted, per reference). */
async function iifEntriesByRef(ctx: ServiceContext, refs: string[]): Promise<Map<string, IifBookEntry>> {
  const out = new Map<string, IifBookEntry>();
  for (let at = 0; at < refs.length; at += IIF_QUERY_CHUNK) {
    const found = await ctx.db
      .select({ id: journalEntries.id, ref: journalEntries.sourceRef, date: journalEntries.date, entryNumber: journalEntries.entryNumber })
      .from(journalEntries)
      .where(and(eq(journalEntries.companyId, ctx.companyId), inArray(journalEntries.sourceRef, refs.slice(at, at + IIF_QUERY_CHUNK))));
    for (const f of found) {
      const known = out.get(f.ref!);
      if (!known || f.entryNumber < known.entryNumber) out.set(f.ref!, { id: f.id, ref: f.ref!, date: f.date, entryNumber: f.entryNumber });
    }
  }
  return out;
}

type IifEntryRows = Map<string, Array<{ accountId: string; amount: string }>>;

/** The rows of these entries, each as account and signed amount (positive is a debit). */
async function iifEntryRows(ctx: ServiceContext, entryIds: string[]): Promise<IifEntryRows> {
  const out: IifEntryRows = new Map();
  for (let at = 0; at < entryIds.length; at += IIF_QUERY_CHUNK) {
    const found = await ctx.db
      .select({
        entryId: journalEntryLines.journalEntryId,
        accountId: journalEntryLines.accountId,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
      })
      .from(journalEntryLines)
      .where(inArray(journalEntryLines.journalEntryId, entryIds.slice(at, at + IIF_QUERY_CHUNK)));
    for (const f of found) {
      const amount = toAmountString(Money.of(f.debit ?? 0).minus(Money.of(f.credit ?? 0)));
      if (Money.isZero(amount)) continue;
      const rows = out.get(f.entryId) ?? [];
      rows.push({ accountId: f.accountId, amount });
      out.set(f.entryId, rows);
    }
  }
  return out;
}

/** Every entry an IIF import posted, for the questions the exact references cannot answer. */
interface IifBooks {
  /** Every `iif:` source reference in the books. */
  refs: Set<string>;
  /**
   * Entries under a reference without rows (`<key>:<place>`), whatever their status, by how the
   * key shows in the reference (iifKeyMarks), in place order.
   */
  byKey: Map<string, IifBookEntry[]>;
  /**
   * Entries that are in the books now (posted, not voided or deleted) under a reference that
   * carries the rows, by their old key.
   */
  rowKeyed: Map<string, IifBookEntry[]>;
}

/**
 * How a key shows in a stored reference: as itself, or, when key and place did not fit the
 * column, as the hash that stands for it (iifSourceRef).
 */
function iifKeyMarks(key: string): string[] {
  return [key, `#${createHash('sha256').update(key).digest('hex').slice(0, 32)}`];
}

/**
 * Reads every IIF entry of the company once. Keys are compared in code, never with LIKE: a
 * customer name in a key may hold "%" or "_", which a LIKE pattern would read as wildcards.
 */
async function loadIifBooks(ctx: ServiceContext): Promise<IifBooks> {
  const found = await ctx.db
    .select({
      id: journalEntries.id,
      ref: journalEntries.sourceRef,
      date: journalEntries.date,
      entryNumber: journalEntries.entryNumber,
      status: journalEntries.status,
      deletedAt: journalEntries.deletedAt,
    })
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, ctx.companyId), like(journalEntries.sourceRef, 'iif:%')));
  const books: IifBooks = { refs: new Set(), byKey: new Map(), rowKeyed: new Map() };
  const placed: Array<{ mark: string; place: number; entry: IifBookEntry }> = [];
  for (const f of found.sort((a, b) => a.entryNumber - b.entryNumber)) {
    const ref = f.ref ?? '';
    const entry: IifBookEntry = { id: f.id, ref, date: f.date, entryNumber: f.entryNumber };
    books.refs.add(ref);
    const rowKey = IIF_ROW_KEYED_REF.exec(ref)?.[1];
    if (rowKey) {
      if (f.status !== 'posted' || f.deletedAt) continue;
      const list = books.rowKeyed.get(rowKey) ?? [];
      list.push(entry);
      books.rowKeyed.set(rowKey, list);
      continue;
    }
    const hashed = /(#[0-9a-f]{32}):(\d+)$/.exec(ref);
    const plain = hashed ? null : /^(.*):(\d+)$/.exec(ref);
    const at = hashed ?? plain;
    if (at) placed.push({ mark: at[1], place: Number(at[2]), entry });
  }
  for (const p of placed.sort((a, b) => a.place - b.place)) {
    const list = books.byKey.get(p.mark) ?? [];
    list.push(p.entry);
    books.byKey.set(p.mark, list);
  }
  return books;
}

/**
 * An A/R or A/P account whose rows are re-pointed when open documents come in. Retainage
 * Receivable is not one; an Accounts Receivable account that happens to be numbered 1250 is
 * (the open-items import tells the two apart the same way).
 */
function isIifControlAccount(a: AccountRef): boolean {
  return (a.subtype === 'accounts_receivable' || a.subtype === 'accounts_payable') && !isRetainageAccount(a);
}

/**
 * True when an entry in the books has the rows this transaction would post: the same accounts
 * and amounts. An A/R or A/P row may sit on another account in the entry (when open invoices and
 * bills come in as documents it is posted to the conversion account), so for those rows only the
 * amount has to be there.
 */
function iifRowsMatch(rows: IifRow[], entry: Array<{ accountId: string; amount: string }>): boolean {
  if (rows.length !== entry.length) return false;
  const left = new Map<string, number>();
  for (const e of entry) {
    const k = `${e.accountId}:${e.amount}`;
    left.set(k, (left.get(k) ?? 0) + 1);
  }
  const moved: string[] = [];
  for (const r of rows) {
    const k = `${r.acct.id}:${r.amount}`;
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    else if (isIifControlAccount(r.acct)) moved.push(r.amount);
    else return false;
  }
  const rest: string[] = [];
  for (const [k, n] of left) for (let i = 0; i < n; i++) rest.push(k.slice(k.lastIndexOf(':') + 1));
  return rest.sort().join('|') === moved.sort().join('|');
}

/**
 * Decides which transactions of a file are already in the books, and the source reference each
 * of the others posts under.
 *
 * Two transactions with the same key in one file are told apart by their place among them
 * (`:0`, `:1` ...), counted over EVERY transaction of the file. It used to be counted only among
 * those that passed the checks, so once a refused one was fixed and the file imported again, it
 * took the place (and the "already imported") of its twin, and the twin posted a second time.
 *
 * A transaction is in the books when:
 *  1. it has no number and an entry carries its own reference (same key with the same rows, same
 *     place); or
 *  2. an entry carries its old key (every numbered transaction, and whatever versions up to
 *     1.8.12 posted, which counted places only among the transactions that passed their checks).
 *     Those entries are paired with the file's transactions of that key: first each with the
 *     transaction that has its rows (account and amount), then the rest in file order. So when
 *     the file now has more transactions of the key than the books (one was refused then and is
 *     fixed now, or another account's fee was added), the ones already posted are found by their
 *     rows and the new one posts; and an entry whose accounts were changed since still stands for
 *     its transaction.
 *     The entries are looked for at the places this file's transactions can have, and, for a key
 *     that still has a transaction left over, at ANY place. A transaction is not always stored at
 *     the place it has in today's file: one posted behind a refused twin sits at `:1`, and a
 *     later file that no longer holds the twin has it at `:0`. Looked for there only, it was not
 *     found and posted a second time; or
 *  3. it has no number and an entry with the same old key has exactly its rows, though the file
 *     wrote an account another way this time.
 *
 * Without the old keys, every file imported by an earlier version would post a second time.
 */
async function planIifTransactions(
  ctx: ServiceContext,
  transactions: IIFTransaction[],
  reads: IifRead[],
): Promise<Array<IifPlan | null>> {
  const keys: IifKeys[] = [];
  const own: string[] = [];
  const placeByPost = new Map<string, number>();
  const countByOld = new Map<string, number>();
  /** Transactions that passed the checks, by old key, in file order. */
  const groups = new Map<string, number[]>();
  for (let i = 0; i < transactions.length; i++) {
    const k = iifKeys(transactions[i]);
    keys.push(k);
    const place = placeByPost.get(k.post) ?? 0;
    placeByPost.set(k.post, place + 1);
    own.push(iifSourceRef(k.post, place));
    countByOld.set(k.old, (countByOld.get(k.old) ?? 0) + 1);
    if (reads[i].problem) continue;
    const members = groups.get(k.old);
    if (members) members.push(i);
    else groups.set(k.old, [i]);
  }

  const wanted = new Set<string>();
  for (const [oldKey, members] of groups) {
    for (let place = 0; place < countByOld.get(oldKey)!; place++) wanted.add(iifSourceRef(oldKey, place));
    for (const i of members) wanted.add(own[i]);
  }
  const byRef = await iifEntriesByRef(ctx, [...wanted]);

  const plans: Array<IifPlan | null> = transactions.map(() => null);
  /** Entries already found to be one of the file's transactions. */
  const claimed = new Set<string>();
  const found = (i: number, entry: IifBookEntry) => {
    plans[i] = { ref: own[i], dup: entry, similar: null };
    claimed.add(entry.id);
  };

  /** What is left of one old key: its transactions not yet found, and entries that may be them. */
  interface Open {
    oldKey: string;
    rest: number[];
    slots: IifBookEntry[];
  }
  /**
   * Pairs each key's transactions with its entries: by rows where that decides who posts (more
   * transactions than entries), then in file order. Returns the transactions left over, per key.
   */
  const pair = async (open: Open[]): Promise<Open[]> => {
    const short = open.filter((g) => g.slots.length > 0 && g.rest.length > g.slots.length);
    const slotRows: IifEntryRows = short.length ? await iifEntryRows(ctx, short.flatMap((g) => g.slots.map((s) => s.id))) : new Map();
    const left: Open[] = [];
    for (const g of open) {
      let rest = g.rest;
      let slots = g.slots;
      if (slots.length > 0 && rest.length > slots.length) {
        const later: number[] = [];
        for (const i of rest) {
          const at = slots.findIndex((s) => iifRowsMatch(reads[i].rows, slotRows.get(s.id) ?? []));
          if (at < 0) {
            later.push(i);
            continue;
          }
          found(i, slots[at]);
          slots = slots.filter((_, n) => n !== at);
        }
        rest = later;
      }
      const over: number[] = [];
      rest.forEach((i, n) => {
        if (n < slots.length) found(i, slots[n]);
        else over.push(i);
      });
      if (over.length) left.push({ oldKey: g.oldKey, rest: over, slots: [] });
    }
    return left;
  };

  // 1. Its own reference; then what is left of each key, against the entries under the old key
  //    at the places this file's transactions can have.
  const first: Open[] = [];
  for (const [oldKey, members] of groups) {
    const rest: number[] = [];
    for (const i of members) {
      const exact = transactions[i].num ? undefined : byRef.get(own[i]);
      if (exact) found(i, exact);
      else rest.push(i);
    }
    if (!rest.length) continue;
    const slots: IifBookEntry[] = [];
    for (let place = 0; place < countByOld.get(oldKey)!; place++) {
      const entry = byRef.get(iifSourceRef(oldKey, place));
      if (entry && !claimed.has(entry.id)) slots.push(entry);
    }
    first.push({ oldKey, rest, slots });
  }
  let left = await pair(first);
  if (!left.length) return plans;

  // 2. Something is left over: the entries under the old key at any other place.
  const books = await loadIifBooks(ctx);
  for (const g of left) {
    g.slots = iifKeyMarks(g.oldKey)
      .flatMap((mark) => books.byKey.get(mark) ?? [])
      .filter((e) => !claimed.has(e.id));
  }
  left = await pair(left);
  const unpaired = left.flatMap((g) => g.rest).sort((a, b) => a - b);

  // 3. No number: the same rows under the same old key, however the file wrote the accounts.
  const loose = unpaired.filter((i) => !transactions[i].num);
  if (loose.length) {
    const candidatesOf = (i: number) => (books.rowKeyed.get(keys[i].old) ?? []).filter((e) => !claimed.has(e.id));
    const ids = new Set<string>();
    for (const i of loose) for (const e of candidatesOf(i)) ids.add(e.id);
    const rowsOf: IifEntryRows = ids.size ? await iifEntryRows(ctx, [...ids]) : new Map();
    for (const i of loose) {
      const candidates = candidatesOf(i);
      const same = candidates.find((e) => iifRowsMatch(reads[i].rows, rowsOf.get(e.id) ?? []));
      if (same) found(i, same);
      else plans[i] = { ref: own[i], dup: null, similar: candidates[0] ?? null };
    }
  }

  // A numbered transaction that posts takes its own place when that is free, else the next free
  // one (its place is taken when the entry there was found to be another of the file's).
  const given = new Set<string>();
  const displaced: number[] = [];
  for (const i of unpaired) {
    if (!transactions[i].num) continue;
    if (books.refs.has(own[i])) {
      displaced.push(i);
      continue;
    }
    plans[i] = { ref: own[i], dup: null, similar: null };
    given.add(own[i]);
  }
  for (const i of displaced) {
    for (let place = 0; ; place++) {
      const ref = iifSourceRef(keys[i].old, place);
      if (given.has(ref) || books.refs.has(ref)) continue;
      plans[i] = { ref, dup: null, similar: null };
      given.add(ref);
      break;
    }
  }
  return plans;
}

/**
 * Named A/R and A/P rows of the transactions importIifTransactions will actually post (date
 * readable, every amount readable and unambiguous, rows balanced and within the ledger limits,
 * date not in a closed period or on/before the closing date — the same checks postJournalEntry
 * makes). Used to apply payments and other control-account activity to the open documents when
 * those come in as documents. A transaction the ledger would refuse must never move a
 * customer's or vendor's balance, or its money would disappear.
 */
async function collectIifControlRows(
  ctx: ServiceContext,
  counts: ImportCounts,
  transactions: IIFTransaction[],
  prepared: IifPrepared,
): Promise<IifControlRow[]> {
  const out: IifControlRow[] = [];
  for (let i = 0; i < transactions.length; i++) {
    const txn = transactions[i];
    const read = prepared.reads[i];
    const plan = prepared.plans[i];
    // The review accounts added for this file are reported here, before the documents' own notes.
    for (const note of read.notes) counts.issues.push(note);
    read.notes = [];
    if (!plan || !read.date) continue;
    const date = read.date;
    const rows: IifControlRow[] = [];
    for (const r of read.rows) {
      if (isRetainageAccount(r.acct)) continue;
      const side = r.acct.subtype === 'accounts_receivable' ? 'ar' : r.acct.subtype === 'accounts_payable' ? 'ap' : null;
      const name = (r.line.name ?? txn.name ?? '').trim();
      if (!side || !name) continue;
      rows.push({ side, name, amount: r.amount, date: date.toISOString().slice(0, 10) });
    }
    if (!rows.length) continue;
    if (plan.dup) {
      // Posted by an earlier import (the ledger skips it now): applied back then already.
      const ref = plan.dup.ref;
      out.push(...rows.map((r) => ({ ...r, ref, posted: true })));
      continue;
    }
    try {
      assertBalanced(
        read.rows.map((r) => {
          const debit = Money.isPositive(r.amount);
          const abs = toAmountString(Money.abs(r.amount));
          return { accountId: '', debit: debit ? abs : null, credit: debit ? null : abs };
        }),
      );
      await assertPeriodOpen(ctx, date);
    } catch (err) {
      if (err instanceof ServiceError) continue; // postJournalEntry will refuse it too
      throw err;
    }
    out.push(...rows.map((r) => ({ ...r, ref: plan.ref })));
  }
  return out;
}

/**
 * Get or create the customer (A/R) / vendor (A/P) an IIF control line names, register it with the
 * resolver and note it in the import report. "Customer:Job" creates the parent chain first.
 */
async function ensureIifName(
  ctx: ServiceContext,
  counts: ImportCounts,
  names: Awaited<ReturnType<typeof loadQbNameResolver>>,
  side: 'ar' | 'ap',
  rawName: string,
): Promise<string | null> {
  const full = rawName.split(':').map((s) => s.trim()).filter(Boolean).join(':');
  const role = side === 'ar' ? 'customer' : 'vendor';
  const hit = names.resolve(full, { side });
  if (hit) return hit.entityId;
  try {
    return await createIifName(ctx, counts, names, side, full);
  } catch (caught) {
    // e.g. two customers already share the name (ambiguous): the line stays unnamed, as before.
    const err = importRowError(caught);
    if (err?.code !== 'VALIDATION') throw caught;
    counts.issues.push({ entity: role, name: full, reason: 'validation', message: `Could not add it to your ${role} list: ${err.message}` });
    return null;
  }
}

async function createIifName(
  ctx: ServiceContext,
  counts: ImportCounts,
  names: Awaited<ReturnType<typeof loadQbNameResolver>>,
  side: 'ar' | 'ap',
  full: string,
): Promise<string> {
  const role = side === 'ar' ? 'customer' : 'vendor';
  let id: string;
  if (side === 'ap') {
    id = (await createVendor(ctx, { displayName: full })).id;
    counts.vendors++;
  } else {
    const segs = full.split(':');
    let parentId: string | null = null;
    for (let i = 1; i <= segs.length; i++) {
      const path = segs.slice(0, i).join(':');
      const existing = names.resolve(path, { side: 'ar' });
      if (existing && i < segs.length) {
        parentId = existing.entityId;
        continue;
      }
      const row = await createCustomer(ctx, { displayName: path, parentId });
      names.add('customer', path, row.id);
      counts.customers++;
      parentId = row.id;
    }
    id = parentId!;
  }
  names.add(role, full, id);
  counts.issues.push({
    entity: role,
    name: full,
    reason: 'note',
    message: `Not on your ${role} list — added so its ${side === 'ar' ? 'Accounts Receivable' : 'Accounts Payable'} lines keep the name.`,
  });
  return id;
}

/**
 * The class a transaction row names. One the class list lacks is added, parents first for
 * "Parent:Sub" (as an account or a customer the books lack is added, and as the General Ledger
 * import adds classes), and noted in the import report. The row used to post with no class and
 * nothing said, so reports by class came up short.
 */
async function ensureIifClass(
  ctx: ServiceContext,
  counts: ImportCounts,
  classIdByPath: Map<string, string>,
  refused: Set<string>,
  raw: string,
): Promise<string | null> {
  const known = classIdByPath.get(normPath(raw));
  if (known) return known;
  const segs = raw.split(':').map((s) => s.trim()).filter(Boolean);
  const full = segs.join(':');
  if (!segs.length || refused.has(normPath(raw))) return null;
  let parentId: string | null = null;
  let path = '';
  try {
    for (const seg of segs) {
      path = path ? `${path}:${seg}` : seg;
      let id = classIdByPath.get(normPath(path));
      if (!id) {
        id = (await createClass(ctx, { name: seg, parentId })).id;
        classIdByPath.set(normPath(path), id);
        counts.classes++;
      }
      parentId = id;
    }
  } catch (caught) {
    // Whatever the class list refuses (a name it cannot hold, an inactive parent), the
    // transaction still posts: a class is never a reason to lose the money.
    const err = importRowError(caught) ?? caught;
    if (!(err instanceof ServiceError)) throw err;
    refused.add(normPath(raw));
    counts.issues.push({
      entity: 'class',
      name: full,
      reason: 'validation',
      message: `Could not add it to your class list, so the transaction rows that name it were posted without a class: ${err.message}`,
    });
    return null;
  }
  classIdByPath.set(normPath(raw), parentId!);
  counts.issues.push({
    entity: 'class',
    name: full,
    reason: 'note',
    message: 'Not on your class list — added so the transaction rows that name it keep their class.',
  });
  return parentId;
}

/** The kind of name a QB transaction type carries (the Name column's list). */
export function iifRoleOfType(type: string | null | undefined): QbNameRole | null {
  const t = (type ?? '').trim().toUpperCase();
  if (['INVOICE', 'PAYMENT', 'CREDIT MEMO', 'CREDITMEMO', 'CASH SALE', 'SALES RECEIPT', 'ESTIMATE', 'STMT CHG', 'CUSTOMER REFUND'].includes(t)) return 'customer';
  if (['BILL', 'BILLCRED', 'BILL REFUND', 'BILLPMT', 'BILL PMT -CHECK', 'BILL PMT -CCARD', 'CHECK', 'CREDIT CARD', 'CC CREDIT', 'ITEM RECEIPT', 'PURCHORD'].includes(t)) return 'vendor';
  if (['PAYCHECK', 'LIABILITY ADJUSTMENT', 'YTD ADJUSTMENT'].includes(t)) return 'employee';
  return null;
}

const IIF_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A date in words ("5 February 2024"), so it reads one way whatever order the person is used to. */
function iifLongDay(d: Date): string {
  return `${d.getUTCDate()} ${IIF_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

async function importIifTransactions(
  ctx: ServiceContext,
  counts: ImportCounts,
  transactions: IIFTransaction[],
  /** The checks and the "already in the books?" answer for each of `transactions` (prepareIifTransactions). */
  prepared: IifPrepared,
  classIdByPath: Map<string, string>,
  /** Open items were brought in as documents: re-point A/R and A/P rows here (see importIIF). */
  redirectControl?: { accountId: string },
): Promise<void> {
  // QB Name column → journal line name (customer / vendor / employee / other name).
  const names = await loadQbNameResolver(ctx);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  /** Classes that could not be added (said once, not for every row that names them). */
  const refusedClasses = new Set<string>();

  for (let i = 0; i < transactions.length; i++) {
    const txn = transactions[i];
    const read = prepared.reads[i];
    const plan = prepared.plans[i];
    const label = `${txn.type || 'TRNS'}${txn.num ? ` #${txn.num}` : ''}`;
    for (const note of read.notes) counts.issues.push(note);

    const date = read.date;
    if (!date || !plan || read.problem) {
      counts.skipped++;
      counts.issues.push({ entity: 'transaction', name: label, reason: 'validation', message: read.problem ?? 'Transaction could not be read.' });
      continue;
    }

    if (plan.dup) {
      counts.skipped++;
      // The file is day/month/year and the entry in the books has another date: it was imported
      // when the date was read month/day/year (by an earlier version, or from a file that did
      // not show its date order). Posting it again would double it, so the person is told which
      // entry it is and how to move it. An imported entry cannot be edited, voided or reversed,
      // and no posted entry's date can be changed: what does work is two ordinary General
      // Journal entries. The entry itself keeps its date, so this is said on every later import
      // of the file; hence the last sentence.
      const n = plan.dup.entryNumber;
      const wrongDate = !!txn.dateAsWritten && day(plan.dup.date) !== day(date);
      counts.issues.push({
        entity: 'transaction',
        name: label,
        reason: 'duplicate',
        message: wrongDate
          ? `Already imported, but on another date. This file's dates are day/month/year, so "${txn.dateAsWritten}" is ${iifLongDay(date)}. ` +
            `${label} in the books (journal entry #${n}) is dated ${iifLongDay(plan.dup.date)}. It was not imported again. ` +
            `An imported entry cannot be edited or voided. To move it, make two General Journal entries: one dated ${iifLongDay(plan.dup.date)} with the same accounts as entry #${n} and the debits and credits swapped, ` +
            `and one dated ${iifLongDay(date)} with the same accounts and amounts as entry #${n}. If you have done that already, nothing more is needed.`
          : `Already imported (journal entry with source ${plan.dup.ref} exists).`,
      });
      continue;
    }

    const lines: PostingLine[] = [];
    const missingNames: Array<{ line: number; side: 'ar' | 'ap'; name: string }> = [];
    let totalDebit = Money.zero();
    let redirected = false;
    for (const { line: l, acct, amount } of read.rows) {
      const classId = l.className?.trim() ? await ensureIifClass(ctx, counts, classIdByPath, refusedClasses, l.className) : null;
      const isDebit = Money.isPositive(amount);
      const abs = toAmountString(Money.abs(amount));
      if (isDebit) totalDebit = totalDebit.plus(abs);
      const toConversion = !!redirectControl && isIifControlAccount(acct);
      if (toConversion) redirected = true;
      const baseMemo = l.memo ?? (l.name ? `Payee: ${l.name}` : null);
      const side = toConversion ? null : controlSideOfAccount(acct);
      const rawName = (l.name || (side ? txn.name : '') || '').trim();
      const named = names.resolve(rawName, {
        side,
        prefer: iifRoleOfType(txn.type),
      });
      // An A/R line's name is a customer and an A/P line's a vendor (QB's rule). A name the lists
      // don't have yet is added just before the entry posts (QuickBooks adds it on import too), so
      // the line never lands on A/R or A/P without its name.
      if (side && rawName && !named) missingNames.push({ line: lines.length, side, name: rawName });
      lines.push({
        accountId: toConversion ? redirectControl!.accountId : acct.id,
        ...(named ? { entityType: named.entityType, entityId: named.entityId } : {}),
        debit: isDebit ? abs : null,
        credit: isDebit ? null : abs,
        memo: toConversion
          ? `QB conversion (was ${acct.path}${l.name ? `, ${l.name}` : ''})${baseMemo ? ` — ${baseMemo}` : ''}`
          : baseMemo,
        classId,
      });
    }

    try {
      for (const m of missingNames) {
        const id = await ensureIifName(ctx, counts, names, m.side, m.name);
        if (id) lines[m.line] = { ...lines[m.line], entityType: m.side === 'ar' ? 'customer' : 'vendor', entityId: id };
      }
      const entry = await postJournalEntry(ctx, {
        date,
        description: txn.memo?.trim() || `QB import: ${label}`,
        // journal_entries.reference holds 100 characters (QB's own DOCNUM is far shorter).
        reference: txn.num ? txn.num.slice(0, 100) : null,
        lines,
        sourceRef: plan.ref,
      });
      counts.transactions++;
      if (redirected) {
        counts.issues.push({
          entity: 'transaction',
          name: label,
          reason: 'note',
          message:
            'Its Accounts Receivable / Payable row was posted to the conversion account, because the open invoices and bills brought in as documents already reflect it.',
        });
      }
      if (plan.similar) {
        // It has no number to tell it apart, and the books hold one like it on other accounts.
        // Usually that is another transaction (the same bank fee in two bank accounts); it can
        // also be this one, imported before its accounts were changed in QuickBooks. An imported
        // entry cannot be voided or deleted, so the way out given is one that works: a General
        // Journal entry that takes the extra one back out.
        const who = iifKeyName(txn);
        counts.issues.push({
          entity: 'transaction',
          name: label,
          reason: 'note',
          message:
            `Another ${txn.type || 'transaction'}${who ? ` for ${who}` : ''} with the same date and amount (${iifLongDay(date)}, ${toAmountString(totalDebit)}) is already in the books on other accounts: journal entry #${plan.similar.entryNumber}. ` +
            `This one was imported as well (journal entry #${entry.entryNumber}). If they are one transaction whose accounts were changed in QuickBooks after it was first imported, one of the two is extra. ` +
            `An imported entry cannot be voided or deleted: to take the extra one out, make a General Journal entry on the same date with its accounts and the debits and credits swapped.`,
        });
      }
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError) {
        counts.skipped++;
        counts.issues.push({ entity: 'transaction', name: label, reason: 'validation', message: err.message });
      } else {
        throw err;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// CSV / XLSX list imports (column mapping)
// ---------------------------------------------------------------------------

/**
 * Caller-supplied mapping from canonical field names to column headers.
 * All fields are optional; unmapped fields are left null.
 */
export interface CsvColumnMapping {
  displayName?: string;
  /** The parent customer of a job ("Customer:Job"), when the file keeps it in its own column. */
  parent?: string;
  companyName?: string;
  email?: string;
  phone?: string;
  billingAddress_line1?: string;
  billingAddress_line2?: string;
  billingAddress_city?: string;
  billingAddress_state?: string;
  billingAddress_zip?: string;
  billingAddress_country?: string;
  // vendor-specific
  address_line1?: string;
  address_city?: string;
  address_state?: string;
  address_zip?: string;
  address_country?: string;
  notes?: string;
  /** Payment terms ("Net 30", "net_30", "Due on receipt"). */
  terms?: string;
  /** Vendors: 1099 vendor (Y / N). */
  is1099?: string;
}

type Row = Record<string, string>;

/** An address object with only the parts that have a value (no empty-string keys). */
function addressOf(parts: Record<string, string>): Record<string, string> | null {
  const out = Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, (v ?? '').trim()]).filter(([, v]) => v));
  return Object.keys(out).length ? out : null;
}

function parseCsvRows(content: string): Row[] {
  const parsed = Papa.parse<Row>(content, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => csvUnsafeText(h.trim()),
    // Our own list exports (lib/csv.ts) prefix formula-like cells ("-Acme") with an apostrophe.
    transform: (v) => csvUnsafeText(v.trim()),
  });
  return parsed.data;
}

async function importCustomerRows(ctx: ServiceContext, rows: Row[], mapping: CsvColumnMapping): Promise<ImportCounts> {
  const counts = emptyCounts();
  // "Customer:Job" names (and a Parent column) keep their hierarchy, as the IIF import does: a job
  // came in as a flat customer literally named "Acme:Kitchen" (and our own export's jobs as
  // top-level customers). Matched by full name, any case.
  const existingRows = await ctx.db
    .select({ id: customersTable.id, displayName: customersTable.displayName, parentId: customersTable.parentId })
    .from(customersTable)
    .where(eq(customersTable.companyId, ctx.companyId));
  const index = customerKeyIndex(existingRows);
  // A Parent column holds the parent's display name — a job made in Ironbooks can be a leaf name
  // ("Kitchen" under "Acme"): resolve it to its full "Acme:Kitchen" path (display names are unique).
  const byId = new Map(existingRows.map((r) => [r.id, r]));
  const fullPathOf = (id: string): string => {
    const parts: string[] = [];
    let cur = byId.get(id);
    for (let guard = 0; cur && guard < 20; guard++) {
      parts.unshift(cur.displayName.split(':').pop()!.trim());
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return parts.join(':');
  };
  const byName = new Map(existingRows.map((r) => [r.displayName.trim().toLowerCase(), r.id]));
  const nameOf = (row: Row) => {
    const raw = mapping.displayName ? (row[mapping.displayName] ?? '').trim() : '';
    const given = mapping.parent ? (row[mapping.parent] ?? '').trim() : '';
    const known = given ? byName.get(given.toLowerCase()) : undefined;
    const parent = known ? fullPathOf(known) : given;
    const full = parent && raw && !raw.toLowerCase().startsWith(`${parent.toLowerCase()}:`) ? `${parent}:${raw}` : raw;
    return full.split(':').map((x) => x.trim()).filter(Boolean).join(':');
  };
  const sortedRows = [...rows].sort((a, b) => nameOf(a).split(':').length - nameOf(b).split(':').length);
  for (const row of sortedRows) {
    const displayName = nameOf(row);
    if (!displayName) {
      counts.skipped++;
      counts.issues.push({ entity: 'customer', name: '(blank)', reason: 'validation', message: 'Row has no display name value.' });
      continue;
    }
    if (index.has(customerKey(displayName))) {
      counts.skipped++;
      counts.issues.push({ entity: 'customer', name: displayName, reason: 'duplicate', message: `Customer "${displayName}" already exists.` });
      continue;
    }
    const segs = displayName.split(':');
    let parentId: string | null = null;
    let parentProblem: string | null = null;
    for (let i = 1; i < segs.length && !parentProblem; i++) {
      const pName = segs.slice(0, i).join(':');
      let pid = index.get(customerKey(pName));
      if (!pid) {
        try {
          const created = await createCustomer(ctx, { displayName: pName, parentId });
          pid = created.id;
          index.set(customerKey(pName), pid);
          counts.customers++;
        } catch (caught) {
          const err = importRowError(caught);
          if (err?.code !== 'VALIDATION') throw caught;
          parentProblem = `Its parent "${pName}" could not be created: ${err.message}`;
        }
      }
      parentId = pid ?? null;
    }
    if (parentProblem) {
      counts.skipped++;
      counts.issues.push({ entity: 'customer', name: displayName, reason: 'validation', message: parentProblem });
      continue;
    }
    const part = (key: keyof CsvColumnMapping) => (mapping[key] ? (row[mapping[key]!] ?? '') : '');
    const terms = normalizeTerms(part('terms'));
    try {
      const made = await createCustomer(ctx, {
        displayName,
        companyName: mapping.companyName ? (row[mapping.companyName] || null) : null,
        email: mapping.email ? (row[mapping.email] || null) : null,
        phone: mapping.phone ? (row[mapping.phone] || null) : null,
        // Only the parts the file has (a street-less "Springfield" is still an address).
        billingAddress: addressOf({
          line1: part('billingAddress_line1'),
          line2: part('billingAddress_line2'),
          city: part('billingAddress_city'),
          state: part('billingAddress_state'),
          zip: part('billingAddress_zip'),
          country: part('billingAddress_country'),
        }),
        notes: mapping.notes ? (row[mapping.notes] || null) : null,
        ...(terms ? { terms } : {}),
        ...(parentId ? { parentId } : {}),
      });
      index.set(customerKey(displayName), made.id);
      counts.customers++;
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        counts.skipped++;
        counts.issues.push({ entity: 'customer', name: displayName, reason: 'validation', message: err.message });
      } else {
        throw err;
      }
    }
  }
  return counts;
}

/** Parse a CSV string and insert customers using the supplied column mapping. */
export async function importCustomersCSV(ctx: ServiceContext, content: string, mapping: CsvColumnMapping): Promise<ImportCounts> {
  assertImportSize(content);
  return withImportLock(ctx, () => withPlannerStats(ctx.db, 'customer import', () => importCustomerRows(ctx, parseCsvRows(content), mapping)));
}

async function importVendorRows(ctx: ServiceContext, rows: Row[], mapping: CsvColumnMapping): Promise<ImportCounts> {
  const counts = emptyCounts();
  const existingVendors = await ctx.db
    .select({ displayName: vendorsTable.displayName })
    .from(vendorsTable)
    .where(eq(vendorsTable.companyId, ctx.companyId));
  const seenVendors = new Set(existingVendors.map((v) => v.displayName.trim().toLowerCase()));
  for (const row of rows) {
    const displayName = mapping.displayName ? (row[mapping.displayName] ?? '').trim() : '';
    if (!displayName) {
      counts.skipped++;
      counts.issues.push({ entity: 'vendor', name: '(blank)', reason: 'validation', message: 'Row has no display name value.' });
      continue;
    }
    if (seenVendors.has(displayName.toLowerCase())) {
      counts.skipped++;
      counts.issues.push({ entity: 'vendor', name: displayName, reason: 'duplicate', message: `Vendor "${displayName}" already exists.` });
      continue;
    }
    const street = mapping.address_line1 ? (row[mapping.address_line1] ?? '') : '';
    const city = mapping.address_city ? (row[mapping.address_city] ?? '') : '';
    const state = mapping.address_state ? (row[mapping.address_state] ?? '') : '';
    const zip = mapping.address_zip ? (row[mapping.address_zip] ?? '') : '';
    const country = mapping.address_country ? (row[mapping.address_country] ?? '') : '';
    const terms = normalizeTerms(mapping.terms ? row[mapping.terms] : '');
    const is1099 = mapping.is1099 ? (row[mapping.is1099] ?? '').trim() : '';
    try {
      await createVendor(ctx, {
        displayName,
        companyName: mapping.companyName ? (row[mapping.companyName] || null) : null,
        email: mapping.email ? (row[mapping.email] || null) : null,
        phone: mapping.phone ? (row[mapping.phone] || null) : null,
        address: street || city || state || zip || country ? { street, city, state, zip, country } : null,
        notes: mapping.notes ? (row[mapping.notes] || null) : null,
        ...(terms ? { terms } : {}),
        ...(is1099 ? { is1099: yes(is1099) } : {}),
      });
      seenVendors.add(displayName.toLowerCase());
      counts.vendors++;
    } catch (caught) {
      const err = importRowError(caught) ?? caught;
      if (err instanceof ServiceError && err.code === 'VALIDATION') {
        counts.skipped++;
        counts.issues.push({ entity: 'vendor', name: displayName, reason: 'validation', message: err.message });
      } else {
        throw err;
      }
    }
  }
  return counts;
}

/** Parse a CSV string and insert vendors using the supplied column mapping. */
export async function importVendorsCSV(ctx: ServiceContext, content: string, mapping: CsvColumnMapping): Promise<ImportCounts> {
  assertImportSize(content);
  return withImportLock(ctx, () => withPlannerStats(ctx.db, 'vendor import', () => importVendorRows(ctx, parseCsvRows(content), mapping)));
}

/**
 * Caller-supplied mapping from canonical item fields to column headers. Account columns may
 * contain an account NAME, full "Parent:Sub" path or CODE; unresolved links are skipped with an
 * issue (the item still imports).
 */
export interface ItemsCsvMapping {
  name?: string;
  sku?: string;
  type?: string;
  description?: string;
  salesPrice?: string;
  purchaseCost?: string;
  incomeAccount?: string;
  expenseAccount?: string;
  assetAccount?: string;
  /** G1: quantity on hand for new inventory items (posted as opening stock). */
  quantityOnHand?: string;
  /** G1: total value of that quantity (blank = quantity x purchase cost). */
  totalValue?: string;
  /** G1: as-of date of the quantity on hand (blank = today). */
  asOfDate?: string;
  /** Taxable (Y / N); blank keeps the default. */
  taxable?: string;
}

async function importItemRows(ctx: ServiceContext, rows: Row[], mapping: ItemsCsvMapping): Promise<ImportCounts> {
  const counts = emptyCounts();
  const lookup = await loadAccountLookup(ctx);
  // Inventory asset accounts a General Ledger import already filled: quantities on hand for
  // items on them come in without a journal entry (posting them would double the inventory).
  const carriedAccountIds = await glImportedAssetAccountIds(ctx);
  const col = (key: keyof ItemsCsvMapping, row: Row): string => (mapping[key] ? (row[mapping[key]!] ?? '').trim() : '');
  const today = await companyToday(ctx);
  for (const row of rows) {
    const name = col('name', row);
    if (!name) {
      counts.skipped++;
      counts.issues.push({ entity: 'item', name: '(blank)', reason: 'validation', message: 'Row has no item name value.' });
      continue;
    }
    // An amount the file has but that is not a number ("12,50" with a decimal comma) is reported,
    // never read as something else or dropped without a word.
    const amountCell = (key: 'salesPrice' | 'purchaseCost', label: string): string | null => {
      const cell = col(key, row);
      const v = parseIifAmount(cell);
      if (cell && v === null) {
        counts.issues.push({ entity: 'item', name, reason: 'validation', message: `${label} "${cell}" is not an amount (write it like 1,250.00) — left blank.` });
      }
      return v;
    };
    const purchaseCost = amountCell('purchaseCost', 'Purchase cost');
    const salesPrice = amountCell('salesPrice', 'Sales price');
    const taxable = col('taxable', row);
    await importItemRow(ctx, counts, lookup, {
      ...(taxable ? { taxable: yes(taxable) } : {}),
      name,
      sku: col('sku', row) || null,
      type: mapIifItemType(col('type', row), {
        assetAccount: col('assetAccount', row),
        quantityOnHand: col('quantityOnHand', row),
        totalValue: col('totalValue', row),
      }),
      description: col('description', row) || null,
      salesPrice,
      purchaseCost,
      incomeAccountRef: col('incomeAccount', row) || undefined,
      expenseAccountRef: col('expenseAccount', row) || undefined,
      assetAccountRef: col('assetAccount', row) || undefined,
      // G1: opening quantity on hand / value (or cost) / as-of date.
      opening: openingFromRow(
        col('quantityOnHand', row),
        col('totalValue', row),
        openingUnitCostOf(col('purchaseCost', row), purchaseCost),
        col('asOfDate', row),
        today,
      ),
      carriedAccountIds,
    });
  }
  return counts;
}

/** Parse a CSV string and insert items using the supplied column mapping. */
export async function importItemsCSV(ctx: ServiceContext, content: string, mapping: ItemsCsvMapping): Promise<ImportCounts> {
  assertImportSize(content);
  return withImportLock(ctx, () => withPlannerStats(ctx.db, 'item import', () => importItemRows(ctx, parseCsvRows(content), mapping)));
}

export interface AccountsCsvMapping {
  code?: string;
  name?: string;
  /** Accepts our types (asset/liability/equity/revenue/expense) or QB type names (BANK, COGS, …). */
  type?: string;
  subtype?: string;
  description?: string;
  /** Optional parent account (code, name or full path). A "Parent:Sub" name also nests. */
  parent?: string;
}

const OUR_ACCOUNT_TYPES = new Set(['asset', 'liability', 'equity', 'revenue', 'expense']);
const DEFAULT_CSV_SUBTYPE: Record<string, string> = {
  asset: 'checking',
  liability: 'accounts_payable',
  equity: 'owners_equity',
  revenue: 'sales',
  expense: 'operating_expenses',
};

/** Resolve a CSV type/subtype pair: native enum values pass through, QB names map via the IIF table. */
function resolveCsvAccountType(rawType: string, rawSubtype: string, name?: string): { type: string; subtype: string } {
  const t = rawType.trim().toLowerCase();
  if (OUR_ACCOUNT_TYPES.has(t)) {
    const subtype = rawSubtype.trim().toLowerCase().replace(/[\s-]+/g, '_');
    return { type: t, subtype: subtype || DEFAULT_CSV_SUBTYPE[t] };
  }
  return mapIifType(rawType, name);
}

async function importAccountRows(
  ctx: ServiceContext,
  rows: Row[],
  mapping: AccountsCsvMapping,
  opts: { replaceStarterChart?: boolean } = {},
): Promise<ImportCounts> {
  const counts = emptyCounts();
  const col = (key: keyof AccountsCsvMapping, row: Row): string => (mapping[key] ? (row[mapping[key]!] ?? '').trim() : '');
  // Topological order: rows without a Parent column come first, then rows whose parent appears in
  // the batch (by code or name), then by colon path depth.
  const rowKeys = new Set<string>();
  for (const r of rows) {
    const nm = col('name', r).toLowerCase();
    const cd = col('code', r).toLowerCase();
    if (nm) rowKeys.add(nm);
    if (cd) rowKeys.add(cd);
  }
  const ordered: Row[] = [];
  const pending = [...rows].sort((a, b) => col('name', a).split(':').length - col('name', b).split(':').length);
  const placed = new Set<string>();
  let progress = true;
  while (pending.length && progress) {
    progress = false;
    for (let i = 0; i < pending.length; ) {
      const r = pending[i];
      const pRef = col('parent', r).toLowerCase();
      if (!pRef || !rowKeys.has(pRef) || placed.has(pRef)) {
        ordered.push(r);
        const nm = col('name', r).toLowerCase();
        const cd = col('code', r).toLowerCase();
        if (nm) placed.add(nm);
        if (cd) placed.add(cd);
        pending.splice(i, 1);
        progress = true;
      } else {
        i++;
      }
    }
  }
  ordered.push(...pending);
  // Replace the starter chart (lib/services/qbStarterChart.ts), as the IIF chart import does.
  const chartRows = opts.replaceStarterChart
    ? ordered
        .filter((r) => col('name', r))
        .map((r) => {
          const fullName = col('name', r);
          const rawType = col('type', r);
          const rawSubtype = col('subtype', r);
          const t = resolveCsvAccountType(rawType, rawSubtype, fullName);
          const parent = col('parent', r);
          const subtypeExplicit = !OUR_ACCOUNT_TYPES.has(rawType.trim().toLowerCase()) || Boolean(rawSubtype);
          return {
            name: parent ? `${parent}:${fullName}` : fullName,
            accntType: rawType ? iifTypeFor(t.type, t.subtype) : '',
            number: col('code', r) || undefined,
            type: rawType ? t.type : undefined,
            subtype: rawType ? t.subtype : undefined,
            subtypeExplicit,
          };
        })
    : [];
  const starterPlan = chartRows.length ? await prepareChartReplace(ctx, chartRows, counts) : null;
  const lookup = await loadAccountLookup(ctx);
  for (const row of ordered) {
    const fullName = col('name', row);
    if (!fullName) {
      counts.skipped++;
      counts.issues.push({ entity: 'account', name: '(blank)', reason: 'validation', message: 'Row has no account name value.' });
      continue;
    }
    const segs = fullName.split(':').map((s) => s.trim()).filter(Boolean);
    const name = segs[segs.length - 1];
    const parentRef = col('parent', row) || (segs.length > 1 ? segs.slice(0, -1).join(':') : '');
    const rawType = col('type', row);
    const rawSubtype = col('subtype', row);
    const typeGiven = Boolean(rawType);
    const subtypeExplicit = !OUR_ACCOUNT_TYPES.has(rawType.trim().toLowerCase()) || Boolean(rawSubtype);
    const { type, subtype } = resolveCsvAccountType(rawType, rawSubtype, fullName);
    let parentId: string | null = null;
    if (parentRef) {
      const p = resolveAccount(lookup, parentRef);
      if (p && p.type === type) parentId = p.id;
      else if (p) {
        counts.issues.push({
          entity: 'account',
          name: fullName,
          reason: 'validation',
          message: `Parent "${parentRef}" is type ${p.type} (cannot parent a ${type} account) — imported at the top level.`,
        });
      } else {
        counts.issues.push({ entity: 'account', name: fullName, reason: 'unmatched-account', message: `Parent "${parentRef}" was not found — imported at the top level.` });
      }
    }
    // Without a number column: already in the chart under this full name (any case)? Matching by
    // the leaf-derived code duplicated "Office Supplies" / "Checking" of a new company and dropped
    // "Office:Telephone" as a copy of "Utilities:Telephone".
    // Replacing the starter chart: a starter account of the same name IS that account, whatever
    // the number (as the IIF import matches by name), so it isn't created a second time.
    // Type conflicts are never silently skipped as duplicates: unused accounts are retyped to
    // match the file, and already-used accounts get a separate account with an explicit note.
    let conflictWith: AccountRef | null = null;
    {
      const parentRow = parentId ? [...lookup.byPath.values()].find((r) => r.id === parentId) : null;
      const pathKey = normPath(parentRow ? `${parentRow.path}:${name}` : name);
      const existingAtPath = lookup.byPathAll.get(pathKey) ?? (lookup.byPath.has(pathKey) ? [lookup.byPath.get(pathKey)!] : []);
      const compatible = existingAtPath.find((e) => !typeGiven || !accountTypesConflict(e, { type, subtype, subtypeExplicit }));
      if (compatible && (!col('code', row) || starterPlan?.matched.has(compatible.id))) {
        counts.skipped++;
        counts.issues.push({ entity: 'account', name: fullName, code: compatible.code, reason: 'duplicate', message: `Account "${fullName}" already exists.` });
        continue;
      }
      if (!compatible && existingAtPath.length > 0 && typeGiven) {
        let retyped = false;
        for (const candidate of existingAtPath) {
          if ((!col('code', row) || candidate.code === col('code', row)) && (await canRetypeAccount(ctx, candidate, { type, subtype }))) {
            const oldLabel = qbAccountTypeLabel(candidate);
            const newLabel = qbAccountTypeLabel({ type, subtype });
            await retypeUnusedAccount(
              ctx,
              candidate,
              { type, subtype },
              'Chart of accounts import: updated unused account type to match imported file',
            );
            candidate.type = type;
            candidate.subtype = subtype;
            lookup.byPath.set(pathKey, candidate);
            counts.issues.push({
              entity: 'account',
              name: fullName,
              code: candidate.code,
              reason: 'note',
              message: `Account "${fullName}" was ${oldLabel} with no postings; updated to ${newLabel} to match your imported file.`,
            });
            retyped = true;
            break;
          }
        }
        if (retyped) continue;
        conflictWith = existingAtPath[0];
      }
    }
    const created = await importAccountRow(ctx, counts, {
      name,
      code: col('code', row) || undefined,
      type,
      subtype,
      description: col('description', row) || null,
      parentId,
      typeGiven,
      subtypeExplicit,
      conflictWith,
    });
    if (created) {
      const parent = parentId ? [...lookup.byPath.values()].find((r) => r.id === parentId) : null;
      addToLookup(lookup, { id: created.id, type, subtype, code: created.code, name, path: parent ? `${parent.path}:${name}` : name });
    }
  }
  if (starterPlan) await finishChartReplace(ctx, chartRows, starterPlan, counts);
  return counts;
}

/**
 * Parse a CSV string and insert chart-of-accounts rows using the supplied column mapping.
 * Dedupe and code-collision behaviour matches importAccountRow so accounts are never
 * silently dropped.
 */
export async function importAccountsCSV(
  ctx: ServiceContext,
  content: string,
  mapping: AccountsCsvMapping,
  opts: { replaceStarterChart?: boolean } = {},
): Promise<ImportCounts> {
  assertImportSize(content);
  return withImportLock(ctx, () => withPlannerStats(ctx.db, 'account import', () => importAccountRows(ctx, parseCsvRows(content), mapping, opts)));
}

// ---------------------------------------------------------------------------
// Excel (.xlsx) list import — the GL-import xlsx reader + the same row importers
// ---------------------------------------------------------------------------

export type ListImportKind = 'customers' | 'vendors' | 'items' | 'accounts';

/** Largest QuickBooks file these imports read (the GL and open-items imports cap at the same). */
export const MAX_QB_IMPORT_BYTES = 60 * 1024 * 1024;

/**
 * Largest request body the import routes read: a 60 MB file sent as base64 (xlsx, 4/3 larger)
 * inside JSON, plus room for the mapping. Checked from Content-Length BEFORE the body is read,
 * so an oversized upload is refused without being held in memory (review P2).
 */
export const MAX_QB_IMPORT_BODY_BYTES = Math.ceil((MAX_QB_IMPORT_BYTES * 4) / 3) + 1024 * 1024;

/** True when the request declares a body larger than the import routes accept. */
export function importBodyTooLarge(headers: { get(name: string): string | null }): boolean {
  const declared = Number(headers.get('content-length') ?? '');
  return Number.isFinite(declared) && declared > MAX_QB_IMPORT_BODY_BYTES;
}

/**
 * Refuse a file over MAX_QB_IMPORT_BYTES before it is parsed (IIF / CSV text or .xlsx bytes):
 * the other import paths already did; these read any size into memory.
 */
export function assertImportSize(content: string | Uint8Array): void {
  const bytes = typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.byteLength;
  if (bytes > MAX_QB_IMPORT_BYTES) {
    throw new ServiceError('VALIDATION', 'The file is larger than 60 MB. Export a smaller date range or list from QuickBooks and import it in parts.');
  }
}

/** Rows of the first worksheet that has a header row (first row with 2+ non-empty cells). */
/** Sheet names that hold each list (our own "all lists" workbook names its sheets after them). */
const SHEET_WORDS: Record<string, RegExp> = {
  customers: /customer/i,
  vendors: /vendor/i,
  items: /item/i,
  accounts: /account/i,
};

/**
 * The first sheet with a header row — the sheet named for `kind` first when there is one: importing
 * Accounts from a workbook whose first sheet was Customers made an expense account per customer.
 */
export function xlsxRows(bytes: Uint8Array, kind?: string): { headers: string[]; rows: Row[]; sheet: string } {
  const all = readXlsx(bytes);
  const want = kind ? SHEET_WORDS[kind] : undefined;
  const sheets = want ? [...all.filter((s) => want.test(s.name)), ...all.filter((s) => !want.test(s.name))] : all;
  for (const s of sheets) {
    const hi = s.rows.findIndex((r) => r.cells.filter((c) => c.trim()).length >= 2);
    if (hi < 0) continue;
    const headers = s.rows[hi].cells.map((c) => c.trim());
    const rows: Row[] = [];
    for (const r of s.rows.slice(hi + 1)) {
      if (!r.cells.some((c) => c.trim())) continue;
      const obj: Row = {};
      headers.forEach((h, i) => {
        if (h) obj[h] = (r.cells[i] ?? '').trim();
      });
      rows.push(obj);
    }
    return { headers: headers.filter(Boolean), rows, sheet: s.name };
  }
  return { headers: [], rows: [], sheet: '' };
}

/** Import a customers / vendors / items / accounts list from an .xlsx workbook. */
export async function importListXlsx(
  ctx: ServiceContext,
  kind: ListImportKind,
  bytes: Uint8Array,
  mapping: Record<string, string>,
  opts: { replaceStarterChart?: boolean } = {},
): Promise<ImportCounts> {
  assertImportSize(bytes);
  let rows: Row[];
  try {
    rows = xlsxRows(bytes, kind).rows;
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    throw new ServiceError('VALIDATION', 'This file could not be read as an Excel workbook (.xlsx).');
  }
  const run = (): Promise<ImportCounts> => {
    switch (kind) {
      case 'customers':
        return importCustomerRows(ctx, rows, mapping as CsvColumnMapping);
      case 'vendors':
        return importVendorRows(ctx, rows, mapping as CsvColumnMapping);
      case 'items':
        return importItemRows(ctx, rows, mapping as ItemsCsvMapping);
      case 'accounts':
        return importAccountRows(ctx, rows, mapping as AccountsCsvMapping, opts);
      default:
        throw new ServiceError('VALIDATION', `Unknown list "${kind as string}".`);
    }
  };
  return withImportLock(ctx, () => withPlannerStats(ctx.db, `${kind} import`, run));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Today as the company's calendar day (Company Preferences time zone), at UTC midnight like every
 * stored date. The UTC day was tomorrow every evening in the Americas (after 7 pm in New York), so
 * opening balances and stock dated "today" landed a day ahead.
 */
async function companyToday(ctx: ServiceContext): Promise<Date> {
  return new Date(`${todayInTimeZone((await getPreferences(ctx)).timezone)}T00:00:00.000Z`);
}

/**
 * Asset accounts holding postings of a QuickBooks General Ledger import (qbgl:* entries). That
 * import brings each account's whole history — the Inventory Asset balance included — so an item
 * list imported afterwards with quantities on hand must not post the same value again.
 */
async function glImportedAssetAccountIds(ctx: ServiceContext): Promise<Set<string>> {
  const rows = await ctx.db
    .selectDistinct({ id: journalEntryLines.accountId })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        like(journalEntries.sourceRef, 'qbgl:%'),
        eq(accounts.type, 'asset'),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

/** Convert an account name to a short alphanumeric code (max 20 chars). */
function sanitiseCode(name: string): string {
  return name
    .trim()
    .replace(/[^a-zA-Z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .toUpperCase()
    .slice(0, 20);
}

/**
 * The code an account with no number of its own gets from its name. Its Latin letters and digits
 * (sanitiseCode), as before, when they say something about the name; otherwise a stable code made
 * from the whole name ("QB-" + 8 hex). A name with no Latin letter or digit ("Касса") gave no code
 * and got the hash already; a name whose own letters are all in another script but that has a
 * digit or hyphen ("Касса 1", "Банк-2") gave a code of that digit alone ("-1"), and two such
 * accounts ("Касса 1", "Банк 1") collided. Names with any Latin letter keep their 1.8.14 code.
 */
function codeFromName(name: string): string {
  const s = sanitiseCode(name);
  const otherLetters = /\p{L}/u.test(name.replace(/[A-Za-z]/g, ''));
  if (s && (/[A-Za-z]/.test(s) || !otherLetters)) return s;
  return name ? `QB-${createHash('sha256').update(name).digest('hex').slice(0, 8).toUpperCase()}` : '';
}

/**
 * Find a free variant of a colliding account code within the 20-char limit by
 * appending '-2', '-3', … to a truncated base. Returns null if none is free.
 */
async function findAvailableCode(ctx: ServiceContext, base: string): Promise<string | null> {
  for (let n = 2; n < 100; n++) {
    const suffix = `-${n}`;
    const candidate = base.slice(0, 20 - suffix.length) + suffix;
    const clash = await ctx.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, candidate)));
    if (!clash.length) return candidate;
  }
  return null;
}
