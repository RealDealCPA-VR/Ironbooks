/**
 * Bank rules as a file: export every rule to a spreadsheet, and bring a spreadsheet back in.
 *
 * Why: a long rule list is easier to read, sort and tidy in Excel than one rule at a time, and the
 * same file moves a set of rules to another company. (QuickBooks Online has "Export rules" /
 * "Import rules" for the same reason.)
 *
 * The file has one row per rule and names instead of ids, so it reads the same in any company:
 *   accounts as "6300 Office Supplies", classes by their full name, the bank account as the Rules
 *   page shows it. Each text condition takes three columns ("Look at 1", "Condition 1", "Text 1"
 *   up to 5), so a rule reads across as: Description or payee | contains | AMAZON.
 *
 * Import is two calls with the same file: `dryRun` answers what each row would do (add, change,
 * nothing, or the reason it cannot be read) and saves nothing; without it the readable rows are
 * saved in one transaction. Rows are paired with the rules already here by rule name.
 *
 * Every query is scoped by ctx.companyId. Nothing here posts to the ledger: a rule set to "Add
 * automatically" only posts later, when the bank feed runs it.
 */
import { and, eq } from 'drizzle-orm';
import { accounts, bankAccounts, classes, transactionRules } from '@/lib/db/schema';
import { csvFile, csvMinimal, csvUnsafeText } from '@/lib/csv';
import { buildXlsx } from '@/lib/export/xlsx';
import { Money, toAmountString } from '@/lib/money';
import {
  MAX_RULE_CONDITIONS,
  ruleConditions,
  ruleJoin,
  type RuleCondition,
  type RuleDirection,
  type RuleField,
  type RuleJoin,
  type RuleMode,
  type RuleOperator,
  type RuleSplit,
  type RuleTextField,
} from '@/lib/bankRules/core';
import { ServiceError, inTransaction, validation, writeAudit, type ServiceContext } from './_base';
import {
  listBankRules,
  refreshStaleSuggestions,
  validateBankRuleInput,
  type BankRule,
  type BankRuleInput,
  type RuleValues,
} from './bankRules';
import { readXlsx } from './qbGlFiles';

// papaparse has no bundled types (see lib/services/import.ts).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Papa = require('papaparse') as {
  parse<T>(input: string, config?: { header?: boolean; skipEmptyLines?: boolean | 'greedy' }): { data: T[] };
};

// ---------------------------------------------------------------------------
// The file's words
// ---------------------------------------------------------------------------

export const FIELD_WORDS: Record<RuleField, string> = {
  any: 'Description or payee',
  description: 'Bank description',
  payee: 'Payee',
  amount: 'Amount',
};
export const OPERATOR_WORDS: Record<RuleOperator, string> = {
  contains: 'contains',
  not_contains: "doesn't contain",
  starts_with: 'starts with',
  ends_with: 'ends with',
  equals: 'is exactly',
  pattern: 'matches pattern',
};
const MODE_WORDS: Record<RuleMode, string> = { suggest: 'Suggest', auto: 'Add automatically' };
const DIRECTION_WORDS: Record<RuleDirection, string> = { any: 'In or out', in: 'Money in', out: 'Money out' };
const JOIN_WORDS: Record<RuleJoin, string> = { all: 'All', any: 'Any' };

const CONDITION_NUMBERS = Array.from({ length: MAX_RULE_CONDITIONS }, (_, i) => i + 1);

/** Column headers of the rule file, in order. */
export const RULE_FILE_HEADER: string[] = [
  'Order',
  'Rule name',
  'On',
  'How',
  'Money',
  'Bank account',
  'Amount from',
  'Amount to',
  'Match',
  ...CONDITION_NUMBERS.flatMap((n) => [`Look at ${n}`, `Condition ${n}`, `Text ${n}`]),
  'Account',
  'Class',
  'Payee',
  'Memo',
  'Split',
  'Learned',
  'Times used',
  'Last used',
];

/** Lower case, straight apostrophes, underscores and dashes as spaces, single spaces. */
function word(s: string | null | undefined): string {
  return (s ?? '')
    .toLowerCase()
    .replace(/[‘’ʼ`]/g, "'")
    .replace(/[_–—-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const FIELD_READ: Record<string, RuleField> = {
  '': 'any',
  'description or payee': 'any',
  'bank description or payee': 'any',
  any: 'any',
  either: 'any',
  'bank description': 'description',
  description: 'description',
  'bank text': 'description',
  payee: 'payee',
  amount: 'amount',
};
const OPERATOR_READ: Record<string, RuleOperator> = {
  '': 'contains',
  contains: 'contains',
  contain: 'contains',
  includes: 'contains',
  "doesn't contain": 'not_contains',
  'doesnt contain': 'not_contains',
  'does not contain': 'not_contains',
  'not contains': 'not_contains',
  'not contain': 'not_contains',
  excludes: 'not_contains',
  'starts with': 'starts_with',
  'begins with': 'starts_with',
  'ends with': 'ends_with',
  'is exactly': 'equals',
  'matches exactly': 'equals',
  exactly: 'equals',
  equals: 'equals',
  is: 'equals',
  'matches pattern': 'pattern',
  pattern: 'pattern',
  wildcard: 'pattern',
};
const MODE_READ: Record<string, RuleMode> = {
  '': 'suggest',
  suggest: 'suggest',
  suggests: 'suggest',
  review: 'suggest',
  'add automatically': 'auto',
  'adds automatically': 'auto',
  automatically: 'auto',
  automatic: 'auto',
  auto: 'auto',
  'auto add': 'auto',
};
const DIRECTION_READ: Record<string, RuleDirection> = {
  '': 'any',
  'in or out': 'any',
  any: 'any',
  both: 'any',
  'money in': 'in',
  in: 'in',
  received: 'in',
  'money out': 'out',
  out: 'out',
  spent: 'out',
};
const JOIN_READ: Record<string, RuleJoin> = { '': 'all', all: 'all', and: 'all', any: 'any', or: 'any' };
const YES = new Set(['y', 'yes', 'true', 'on', '1']);
const NO = new Set(['n', 'no', 'false', 'off', '0']);

// ---------------------------------------------------------------------------
// Names for ids (export) and ids for names (import)
// ---------------------------------------------------------------------------

interface AccountName { id: string; code: string; name: string; isActive: boolean }
interface ClassName { id: string; name: string; path: string }
interface BankName { id: string; label: string; bankName: string; last4: string; glLabel: string; glName: string }

interface Names {
  accountLabel: Map<string, string>;
  classLabel: Map<string, string>;
  bankLabel: Map<string, string>;
  accountRows: AccountName[];
  classRows: ClassName[];
  bankRows: BankName[];
}

async function loadNames(ctx: ServiceContext): Promise<Names> {
  const accountRows = await ctx.db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, isActive: accounts.isActive })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
  const accountLabel = new Map(accountRows.map((a) => [a.id, `${a.code} ${a.name}`.trim()]));

  const rawClasses = await ctx.db
    .select({ id: classes.id, name: classes.name, parentId: classes.parentId })
    .from(classes)
    .where(eq(classes.companyId, ctx.companyId));
  const classById = new Map(rawClasses.map((c) => [c.id, c]));
  const classPath = (id: string): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let cur = classById.get(id);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      parts.unshift(cur.name);
      cur = cur.parentId ? classById.get(cur.parentId) : undefined;
    }
    return parts.join(':');
  };
  const classRows = rawClasses.map((c) => ({ id: c.id, name: c.name, path: classPath(c.id) }));
  const classLabel = new Map(classRows.map((c) => [c.id, c.path]));

  const rawBanks = await ctx.db
    .select({ id: bankAccounts.id, bankName: bankAccounts.bankName, accountNumber: bankAccounts.accountNumber, accountId: bankAccounts.accountId })
    .from(bankAccounts)
    .where(eq(bankAccounts.companyId, ctx.companyId));
  const acctById = new Map(accountRows.map((a) => [a.id, a]));
  const bankRows = rawBanks.map((b) => {
    // Only the last four digits ever go into the file (the Rules page shows the same).
    const digits = (b.accountNumber ?? '').replace(/\D/g, '');
    const last4 = digits.length >= 4 ? digits.slice(-4) : '';
    const gl = acctById.get(b.accountId);
    return {
      id: b.id,
      bankName: b.bankName,
      last4,
      label: last4 ? `${b.bankName} (...${last4})` : b.bankName,
      glLabel: gl ? `${gl.code} ${gl.name}`.trim() : '',
      glName: gl?.name ?? '',
    };
  });
  const bankLabel = new Map(bankRows.map((b) => [b.id, b.label]));
  return { accountLabel, classLabel, bankLabel, accountRows, classRows, bankRows };
}

type Found = { id: string } | { problem: string };

/** The one row whose key matches, or why not. `pick` narrows several matches (e.g. active only). */
function findOne<T extends { id: string }>(
  rows: T[],
  keys: (row: T) => string[],
  cell: string,
  what: string,
  pick?: (rows: T[]) => T[],
): Found | null {
  const want = word(cell);
  if (!want) return null;
  let hits = rows.filter((r) => keys(r).some((k) => word(k) === want));
  if (hits.length > 1 && pick) {
    const narrowed = pick(hits);
    if (narrowed.length >= 1) hits = narrowed;
  }
  if (hits.length === 1) return { id: hits[0].id };
  if (hits.length > 1) return { problem: `More than one ${what} is called "${cell}".` };
  return null;
}

function findAccount(names: Names, cell: string): Found {
  const active = (rows: AccountName[]) => rows.filter((a) => a.isActive);
  const rest = cell.replace(/^\S+\s+/, ''); // "6300 Office Supplies" → "Office Supplies"
  const leaf = cell.includes(':') ? cell.slice(cell.lastIndexOf(':') + 1) : '';
  const tries: Array<() => Found | null> = [
    () => findOne(names.accountRows, (a) => [`${a.code} ${a.name}`], cell, 'account', active),
    () => findOne(names.accountRows, (a) => [a.name], cell, 'account', active),
    () => findOne(names.accountRows, (a) => [a.code], cell, 'account', active),
    // Another company's file: the number in front may differ here, the name may not.
    () => (rest && rest !== cell ? findOne(names.accountRows, (a) => [a.name], rest, 'account', active) : null),
    () => (leaf ? findOne(names.accountRows, (a) => [a.name], leaf, 'account', active) : null),
  ];
  let ambiguous: string | null = null;
  for (const t of tries) {
    const r = t();
    if (r && 'id' in r) return r;
    if (r && 'problem' in r && !ambiguous) ambiguous = r.problem;
  }
  if (ambiguous) return { problem: `${ambiguous} Use the account number with the name, such as "6300 Office Supplies".` };
  return { problem: `Account "${cell}" is not in this company's chart of accounts.` };
}

function findClass(names: Names, cell: string): Found {
  return (
    findOne(names.classRows, (c) => [c.path], cell, 'class') ??
    findOne(names.classRows, (c) => [c.name], cell, 'class') ?? { problem: `Class "${cell}" is not in this company's class list.` }
  );
}

function findBank(names: Names, cell: string): Found {
  const dots = cell.replace(/…/g, '...');
  return (
    findOne(names.bankRows, (b) => [b.label, `${b.bankName} ...${b.last4}`], dots, 'bank account') ??
    findOne(names.bankRows, (b) => [b.bankName], cell, 'bank account') ??
    findOne(names.bankRows, (b) => [b.glLabel, b.glName], cell, 'bank account') ??
    findOne(names.bankRows, (b) => (b.last4 ? [b.last4] : []), cell.replace(/\D/g, ''), 'bank account') ?? {
      problem: `Bank account "${cell}" is not set up in this company. Clear the cell to use the rule for every bank account.`,
    }
  );
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function splitText(splits: RuleSplit[], names: Names): string {
  return splits
    .map((s) => {
      const cls = s.classId ? names.classLabel.get(s.classId) : '';
      return `${s.percent}% ${names.accountLabel.get(s.accountId) ?? ''}${cls ? ` [${cls}]` : ''}`;
    })
    .join('; ');
}

type AnyCondition = { field: RuleField; operator: RuleOperator; value: string };

function ruleRow(rule: BankRule, position: number, names: Names): string[] {
  const conds: AnyCondition[] = [];
  if (rule.matchField === 'amount' && rule.matchValue.trim()) {
    conds.push({ field: 'amount', operator: 'equals', value: rule.matchValue.trim() });
  }
  conds.push(...ruleConditions(rule));
  const cells: string[] = [];
  for (let i = 0; i < MAX_RULE_CONDITIONS; i++) {
    const c = conds[i];
    cells.push(c ? FIELD_WORDS[c.field] : '', c ? OPERATOR_WORDS[c.operator] : '', c ? c.value : '');
  }
  const hasSplit = !!rule.splits && rule.splits.length > 0;
  return [
    String(position),
    rule.name,
    rule.enabled ? 'Y' : 'N',
    MODE_WORDS[rule.mode === 'auto' ? 'auto' : 'suggest'],
    DIRECTION_WORDS[rule.direction === 'in' ? 'in' : rule.direction === 'out' ? 'out' : 'any'],
    rule.bankAccountId ? names.bankLabel.get(rule.bankAccountId) ?? '' : '',
    rule.amountMin ? toAmountString(rule.amountMin) : '',
    rule.amountMax ? toAmountString(rule.amountMax) : '',
    conds.length > 1 ? JOIN_WORDS[ruleJoin(rule)] : '',
    ...cells,
    !hasSplit && rule.setAccountId ? names.accountLabel.get(rule.setAccountId) ?? '' : '',
    rule.setClassId ? names.classLabel.get(rule.setClassId) ?? '' : '',
    rule.setPayee ?? '',
    rule.setMemo ?? '',
    hasSplit ? splitText(rule.splits!, names) : '',
    rule.learned ? 'Y' : 'N',
    String(rule.appliedCount ?? 0),
    rule.lastAppliedAt ? rule.lastAppliedAt.toISOString().slice(0, 10) : '',
  ];
}

export type RuleFileFormat = 'csv' | 'xlsx';

export interface RuleFile {
  filename: string;
  contentType: string;
  body: string | Buffer;
  /** Number of rules in the file. */
  count: number;
}

/** Every rule (on and off) in the order it is checked, as a CSV or Excel file. */
export async function exportBankRules(ctx: ServiceContext, format: RuleFileFormat = 'csv'): Promise<RuleFile> {
  if (format !== 'csv' && format !== 'xlsx') throw validation('Format must be csv or xlsx.');
  const rules = await listBankRules(ctx);
  const names = await loadNames(ctx);
  const rows = rules.map((r, i) => ruleRow(r, i + 1, names));
  const base = `bank-rules-${new Date().toISOString().slice(0, 10)}`;
  if (format === 'xlsx') {
    return {
      filename: `${base}.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      body: buildXlsx({ sheetName: 'Bank rules', columns: RULE_FILE_HEADER.map((h) => ({ header: h })), rows }),
      count: rules.length,
    };
  }
  return {
    filename: `${base}.csv`,
    contentType: 'text/csv; charset=utf-8',
    body: csvFile([RULE_FILE_HEADER, ...rows].map((r) => r.map((c) => csvMinimal(c)).join(','))),
    count: rules.length,
  };
}

// ---------------------------------------------------------------------------
// Import: read the file
// ---------------------------------------------------------------------------

/** Most rules one file may hold, and the largest file accepted. */
export const MAX_IMPORT_RULES = 2000;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

/** Other spellings of a column header that are read as that column. */
const HEADER_ALIASES: Record<string, string> = {
  name: 'rule name',
  rule: 'rule name',
  enabled: 'on',
  active: 'on',
  mode: 'how',
  direction: 'money',
  'money in or out': 'money',
  'bank or card account': 'bank account',
  'smallest amount': 'amount from',
  'amount min': 'amount from',
  'largest amount': 'amount to',
  'amount max': 'amount to',
  'match all or any': 'match',
  category: 'account',
  splits: 'split',
  priority: 'order',
};

interface Grid {
  /** header (normalized) → column index */
  col: Map<string, number>;
  /** data rows with their 1-based line in the file */
  rows: { line: number; cells: string[] }[];
}

function toGrid(table: string[][]): Grid {
  const clean = table.map((r) => r.map((c) => csvUnsafeText(String(c ?? '').replace(/^﻿/, '').trim()).trim()));
  const headAt = clean.findIndex((r) => r.some((c) => c !== ''));
  if (headAt < 0) throw validation('The file is empty.');
  const col = new Map<string, number>();
  clean[headAt].forEach((h, i) => {
    const key = HEADER_ALIASES[word(h)] ?? word(h);
    if (key && !col.has(key)) col.set(key, i);
  });
  if (!col.has('rule name')) {
    throw validation(
      'This does not look like a bank rules file: there is no "Rule name" column. Export your rules first to get a file with the right columns.',
    );
  }
  const rows: Grid['rows'] = [];
  clean.forEach((cells, i) => {
    if (i <= headAt || cells.every((c) => c === '')) return;
    rows.push({ line: i + 1, cells });
  });
  if (rows.length === 0) throw validation('The file has column headers but no rules.');
  if (rows.length > MAX_IMPORT_RULES) {
    throw validation(`The file has ${rows.length} rules. At most ${MAX_IMPORT_RULES} can be imported at once.`);
  }
  return { col, rows };
}

export interface RuleFileInput {
  /** Text of a .csv file. */
  csv?: string | null;
  /** A .xlsx workbook, base64 (the first sheet that has a "Rule name" column is read). */
  xlsxBase64?: string | null;
}

function readFile(input: RuleFileInput): Grid {
  if (input.xlsxBase64) {
    if (input.xlsxBase64.length > MAX_IMPORT_BYTES * 1.4) throw validation('The file is too large (2 MB at most).');
    const sheets = readXlsx(new Uint8Array(Buffer.from(input.xlsxBase64, 'base64')));
    let firstError: unknown = null;
    for (const s of sheets) {
      try {
        return toGrid(s.rows.map((r) => r.cells));
      } catch (err) {
        firstError ??= err;
      }
    }
    throw firstError ?? validation('The workbook has no sheets.');
  }
  const text = input.csv ?? '';
  if (!text.trim()) throw validation('Choose a .csv or .xlsx file of bank rules.');
  if (text.length > MAX_IMPORT_BYTES) throw validation('The file is too large (2 MB at most).');
  return toGrid(Papa.parse<string[]>(text, { header: false, skipEmptyLines: 'greedy' }).data);
}

// ---------------------------------------------------------------------------
// Import: one row → rule fields
// ---------------------------------------------------------------------------

function amountCell(raw: string, label: string, problems: string[]): string | null {
  const t = raw.replace(/[$,\s]/g, '');
  if (!t) return null;
  try {
    Money.of(t);
  } catch {
    problems.push(`${label} "${raw}" is not a number.`);
    return null;
  }
  return t;
}

function readSplits(raw: string, names: Names, problems: string[]): RuleSplit[] | null {
  const out: RuleSplit[] = [];
  for (const part of raw.split(';').map((p) => p.trim()).filter(Boolean)) {
    const m = /^([\d.]+)\s*%\s*(.+?)(?:\s*\[([^\]]+)\])?$/.exec(part);
    if (!m) {
      problems.push(`Split "${part}" could not be read. Write it as "60% 6300 Office Supplies; 40% 6400 Travel".`);
      return null;
    }
    const acct = findAccount(names, m[2].trim());
    if ('problem' in acct) {
      problems.push(acct.problem);
      return null;
    }
    let classId: string | null = null;
    if (m[3]) {
      const cls = findClass(names, m[3].trim());
      if ('problem' in cls) {
        problems.push(cls.problem);
        return null;
      }
      classId = cls.id;
    }
    out.push({ accountId: acct.id, classId, percent: m[1] });
  }
  return out.length > 0 ? out : null;
}

interface ParsedRow {
  line: number;
  name: string;
  /** Position from the Order column (null when the column is absent or the cell is empty). */
  order: number | null;
  /** Only the fields whose column is in the file; an update keeps the rest as they are. */
  fields: Partial<BankRuleInput>;
  problems: string[];
}

function parseRow(grid: Grid, row: Grid['rows'][number], names: Names): ParsedRow {
  const problems: string[] = [];
  const has = (h: string) => grid.col.has(h);
  const cell = (h: string) => (has(h) ? row.cells[grid.col.get(h)!] ?? '' : '');
  function choose<T>(h: string, table: Record<string, T>, label: string, fallback: T): T {
    const v = table[word(cell(h))];
    if (v !== undefined) return v;
    const examples = Object.keys(table).filter(Boolean).slice(0, 6).join(', ');
    problems.push(`${label} "${cell(h)}" is not understood. Use one of: ${examples}.`);
    return fallback;
  }

  const fields: Partial<BankRuleInput> = {};
  const name = cell('rule name');
  if (!name) problems.push('The rule has no name.');
  fields.name = name;

  let order: number | null = null;
  if (cell('order')) {
    const n = Number(cell('order'));
    if (Number.isFinite(n)) order = n;
    else problems.push(`Order "${cell('order')}" is not a number.`);
  }

  if (has('on')) {
    const v = word(cell('on'));
    if (v === '' || YES.has(v)) fields.enabled = true;
    else if (NO.has(v)) fields.enabled = false;
    else problems.push(`On "${cell('on')}" should be Y or N.`);
  }
  if (has('how')) fields.mode = choose('how', MODE_READ, 'How', 'suggest');
  if (has('money')) fields.direction = choose('money', DIRECTION_READ, 'Money', 'any');
  if (has('bank account')) {
    if (!cell('bank account')) fields.bankAccountId = null;
    else {
      const b = findBank(names, cell('bank account'));
      if ('problem' in b) problems.push(b.problem);
      else fields.bankAccountId = b.id;
    }
  }
  if (has('amount from')) fields.amountMin = amountCell(cell('amount from'), 'Amount from', problems);
  if (has('amount to')) fields.amountMax = amountCell(cell('amount to'), 'Amount to', problems);

  // Text conditions are read as one group: a file with any "Text n" column sets them all.
  if (CONDITION_NUMBERS.some((n) => has(`text ${n}`))) {
    const conds: AnyCondition[] = [];
    for (const n of CONDITION_NUMBERS) {
      const value = cell(`text ${n}`);
      if (!value) {
        if (cell(`look at ${n}`) || cell(`condition ${n}`)) problems.push(`Condition ${n} has no text.`);
        continue;
      }
      conds.push({
        field: choose(`look at ${n}`, FIELD_READ, `Look at ${n}`, 'any'),
        operator: choose(`condition ${n}`, OPERATOR_READ, `Condition ${n}`, 'contains'),
        value,
      });
    }
    if (conds.some((c) => c.field === 'amount') && conds.length > 1) {
      problems.push('An "Amount" condition cannot be combined with text conditions. Use "Amount from" and "Amount to" instead.');
    } else {
      const [first, ...more] = conds;
      fields.matchField = first?.field ?? 'any';
      fields.matchOperator = first?.operator ?? 'contains';
      fields.matchValue = first?.value ?? '';
      fields.moreConditions =
        more.length > 0 ? more.map((c): RuleCondition => ({ field: c.field as RuleTextField, operator: c.operator, value: c.value })) : null;
    }
    fields.conditionJoin = has('match') ? choose('match', JOIN_READ, 'Match', 'all') : 'all';
  }

  const splitRaw = cell('split');
  if (has('split') && splitRaw) {
    fields.splits = readSplits(splitRaw, names, problems);
    fields.setAccountId = null;
  } else {
    if (has('split')) fields.splits = null;
    if (has('account')) {
      if (!cell('account')) fields.setAccountId = null;
      else {
        const a = findAccount(names, cell('account'));
        if ('problem' in a) problems.push(a.problem);
        else fields.setAccountId = a.id;
      }
    }
  }
  if (has('class')) {
    if (!cell('class')) fields.setClassId = null;
    else {
      const c = findClass(names, cell('class'));
      if ('problem' in c) problems.push(c.problem);
      else fields.setClassId = c.id;
    }
  }
  if (has('payee')) fields.setPayee = cell('payee') || null;
  if (has('memo')) fields.setMemo = cell('memo') || null;
  if (has('learned')) fields.learned = YES.has(word(cell('learned')));

  return { line: row.line, name, order, fields, problems };
}

// ---------------------------------------------------------------------------
// Import: plan and save
// ---------------------------------------------------------------------------

/** What to do with a row whose name is already a rule here. */
export type OnSameName = 'update' | 'skip' | 'add';

export interface ImportOptions extends RuleFileInput {
  /** true: only answer what would happen. Nothing is saved. */
  dryRun?: boolean;
  /** Default 'update'. */
  onSameName?: OnSameName;
  /** Default true: the file's rules are checked in the file's order, ahead of rules not in it. */
  useFileOrder?: boolean;
}

export type ImportAction = 'create' | 'update' | 'unchanged' | 'skip' | 'error';

export interface ImportRowResult {
  line: number;
  name: string;
  action: ImportAction;
  /** Why the row cannot be imported (action 'error'), or why it was left alone ('skip'). */
  problems: string[];
  /** 'Description or payee contains "AMAZON" · Money out' */
  when: string;
  /** '6300 Office Supplies · Payee Amazon' */
  then: string;
  mode: RuleMode | null;
}

export interface ImportResult {
  dryRun: boolean;
  rows: ImportRowResult[];
  counts: Record<ImportAction, number>;
  /** Rows to add or change that post lines on their own ("Add automatically"). */
  autoCount: number;
  /** The order of the rules already here changes (or would). */
  reordered: boolean;
}

const COMPARED = [
  'name', 'matchField', 'matchOperator', 'matchValue', 'conditionJoin', 'bankAccountId', 'direction',
  'setAccountId', 'setClassId', 'setPayee', 'setMemo', 'mode', 'enabled',
] as const;

function sameRule(a: RuleValues, b: BankRule): boolean {
  for (const k of COMPARED) if ((a[k] ?? null) !== (b[k] ?? null)) return false;
  const amt = (v: unknown) => (v == null || v === '' ? null : toAmountString(String(v)));
  if (amt(a.amountMin) !== amt(b.amountMin) || amt(a.amountMax) !== amt(b.amountMax)) return false;
  const conds = (v: unknown) => JSON.stringify(((v as RuleCondition[] | null) ?? []).map((c) => [c.field, c.operator, c.value]));
  if (conds(a.moreConditions) !== conds(b.moreConditions)) return false;
  const splits = (v: unknown) =>
    JSON.stringify(((v as RuleSplit[] | null) ?? []).map((s) => [s.accountId, s.classId ?? null, Money.of(s.percent).toString()]));
  return splits(a.splits) === splits(b.splits);
}

function whenText(v: RuleValues, names: Names): string {
  const parts: string[] = [];
  if (v.matchField === 'amount' && v.matchValue) parts.push(`Amount is ${v.matchValue}`);
  const conds = ruleConditions({
    matchField: v.matchField ?? 'any',
    matchOperator: v.matchOperator ?? 'contains',
    matchValue: v.matchValue ?? '',
    moreConditions: v.moreConditions ?? null,
  });
  if (conds.length > 0) {
    parts.push(
      conds
        .map((c) => `${FIELD_WORDS[c.field]} ${OPERATOR_WORDS[c.operator]} "${c.value}"`)
        .join(v.conditionJoin === 'any' ? ' or ' : ' and '),
    );
  }
  if (v.direction === 'in') parts.push('Money in');
  if (v.direction === 'out') parts.push('Money out');
  if (v.amountMin && v.amountMax && v.amountMin === v.amountMax) parts.push(`Amount ${v.amountMin}`);
  else if (v.amountMin && v.amountMax) parts.push(`Amount ${v.amountMin} to ${v.amountMax}`);
  else if (v.amountMin) parts.push(`At least ${v.amountMin}`);
  else if (v.amountMax) parts.push(`Up to ${v.amountMax}`);
  if (v.bankAccountId) parts.push(`Only ${names.bankLabel.get(v.bankAccountId) ?? 'one bank account'}`);
  return parts.join(' · ');
}

function thenText(v: RuleValues, names: Names): string {
  const parts: string[] = [];
  if (v.splits && v.splits.length > 0) parts.push(`Split: ${splitText(v.splits, names)}`);
  else if (v.setAccountId) parts.push(names.accountLabel.get(v.setAccountId) ?? 'Account');
  if (v.setClassId) parts.push(`Class ${names.classLabel.get(v.setClassId) ?? '?'}`);
  if (v.setPayee) parts.push(`Payee ${v.setPayee}`);
  if (v.setMemo) parts.push(`Memo "${v.setMemo}"`);
  return parts.join(' · ');
}

interface Planned {
  row: ParsedRow;
  action: ImportAction;
  problems: string[];
  values: RuleValues | null;
  existing: BankRule | null;
}

/** An existing rule's saved fields as rule input, so a file that leaves a column out keeps it. */
function inputOf(r: BankRule): BankRuleInput {
  return {
    name: r.name,
    matchField: r.matchField as RuleField,
    matchOperator: r.matchOperator as RuleOperator,
    matchValue: r.matchValue,
    moreConditions: (r.moreConditions as RuleCondition[] | null) ?? null,
    conditionJoin: ruleJoin(r),
    bankAccountId: r.bankAccountId,
    direction: r.direction as RuleDirection,
    amountMin: r.amountMin,
    amountMax: r.amountMax,
    setAccountId: r.setAccountId,
    setClassId: r.setClassId,
    setPayee: r.setPayee,
    setMemo: r.setMemo,
    splits: r.splits,
    mode: r.mode as RuleMode,
    enabled: r.enabled,
    learned: r.learned,
  };
}

async function plan(ctx: ServiceContext, opts: ImportOptions, names: Names, existing: BankRule[]): Promise<Planned[]> {
  const onSameName = opts.onSameName ?? 'update';
  if (!['update', 'skip', 'add'].includes(onSameName)) throw validation('onSameName must be update, skip or add.');
  const grid = readFile(opts);
  const byName = new Map<string, BankRule[]>();
  for (const r of existing) byName.set(word(r.name), [...(byName.get(word(r.name)) ?? []), r]);

  const seenAt = new Map<string, number>();
  const out: Planned[] = [];
  for (const raw of grid.rows) {
    const row = parseRow(grid, raw, names);
    const problems = [...row.problems];
    const key = word(row.name);
    const same = key ? byName.get(key) ?? [] : [];
    let action: ImportAction = 'create';
    let target: BankRule | null = null;

    if (key && onSameName !== 'add') {
      const first = seenAt.get(key);
      if (first !== undefined) problems.push(`The name "${row.name}" is also on line ${first} of the file. Give each rule its own name.`);
      else seenAt.set(key, row.line);
      if (same.length > 1) {
        problems.push(
          `${same.length} rules here are already called "${row.name}". Rename them so each name is used once, or choose "Add as new rules".`,
        );
      } else if (same.length === 1) {
        if (onSameName === 'skip') {
          out.push({ row, action: 'skip', problems: ['A rule with this name is already here.'], values: null, existing: same[0] });
          continue;
        }
        action = 'update';
        target = same[0];
      }
    }

    let values: RuleValues | null = null;
    if (problems.length === 0) {
      const input: BankRuleInput = target ? { ...inputOf(target), ...row.fields } : { ...row.fields, name: row.name };
      // An update never changes whether the rule was learned (updateBankRule keeps it too).
      if (target) input.learned = target.learned;
      const keepAccountIds = target
        ? new Set([...(target.setAccountId ? [target.setAccountId] : []), ...(target.splits ?? []).map((s) => s.accountId)])
        : undefined;
      try {
        values = await validateBankRuleInput(ctx, input, { keepAccountIds });
      } catch (err) {
        if (!(err instanceof ServiceError)) throw err;
        problems.push(err.message);
      }
    }
    if (problems.length > 0 || !values) {
      out.push({ row, action: 'error', problems, values: null, existing: target });
      continue;
    }
    if (target && sameRule(values, target)) action = 'unchanged';
    out.push({ row, action, problems: [], values, existing: target });
  }
  return out;
}

/** The rows that end up as rules, in the file's order (by Order number when every row has one). */
function fileOrder(planned: Planned[]): Planned[] {
  const kept = planned.filter((p) => p.action === 'create' || p.action === 'update' || p.action === 'unchanged');
  if (kept.length > 0 && kept.every((p) => p.row.order !== null)) {
    return [...kept].sort((a, b) => a.row.order! - b.row.order! || a.row.line - b.row.line);
  }
  return kept;
}

/**
 * Read a rule file and (unless dryRun) save it: new names are added, names already here are
 * changed, left alone or added again by `onSameName`. Rows that cannot be read are reported and
 * left out; the others are saved together or not at all.
 */
export async function importBankRules(ctx: ServiceContext, opts: ImportOptions): Promise<ImportResult> {
  const dryRun = opts.dryRun === true;
  const useFileOrder = opts.useFileOrder !== false;
  const names = await loadNames(ctx);
  const existing = await listBankRules(ctx);
  const planned = await plan(ctx, opts, names, existing);

  const ordered = fileOrder(planned);
  const inFile = new Set(ordered.map((p) => p.existing?.id).filter((id): id is string => !!id));
  const others = existing.filter((r) => !inFile.has(r.id));
  // Would the rules already here change places? Compare their ids in the old and the new order.
  const oldIds = existing.map((r) => r.id);
  const newOldIds = [...ordered.filter((p) => p.existing).map((p) => p.existing!.id), ...others.map((r) => r.id)];
  const reordered = useFileOrder && oldIds.join() !== newOldIds.join();

  const counts: Record<ImportAction, number> = { create: 0, update: 0, unchanged: 0, skip: 0, error: 0 };
  for (const p of planned) counts[p.action] += 1;
  const result: ImportResult = {
    dryRun,
    rows: planned.map((p) => ({
      line: p.row.line,
      name: p.row.name,
      action: p.action,
      problems: p.problems,
      when: p.values ? whenText(p.values, names) : '',
      then: p.values ? thenText(p.values, names) : '',
      mode: p.values ? ((p.values.mode ?? 'suggest') as RuleMode) : null,
    })),
    counts,
    autoCount: planned.filter((p) => (p.action === 'create' || p.action === 'update') && p.values?.mode === 'auto').length,
    reordered,
  };
  if (dryRun || (counts.create + counts.update === 0 && !reordered)) return result;

  await inTransaction(ctx, async (tx) => {
    /** The saved rule's id per file row that ends up as a rule. */
    const idOf = new Map<Planned, string>();
    for (const p of planned) {
      if (p.action === 'create') {
        const [row] = await tx.db
          .insert(transactionRules)
          .values({ ...p.values!, priority: 0, companyId: tx.companyId })
          .returning();
        idOf.set(p, row.id);
        await writeAudit(tx, {
          action: 'create',
          entityType: 'transaction_rule',
          entityId: row.id,
          newValues: { ...row, source: 'rule file import' },
        });
      } else if (p.action === 'update') {
        const before = p.existing!;
        const now = new Date(Math.max(Date.now(), before.updatedAt.getTime() + 1));
        const [row] = await tx.db
          .update(transactionRules)
          .set({ ...p.values!, updatedAt: now })
          .where(and(eq(transactionRules.id, before.id), eq(transactionRules.companyId, tx.companyId), eq(transactionRules.isActive, true)))
          .returning();
        if (!row) throw new ServiceError('CONFLICT', `Rule "${before.name}" was deleted while the file was being imported. Try again.`);
        idOf.set(p, before.id);
        await writeAudit(tx, {
          action: 'update',
          entityType: 'transaction_rule',
          entityId: before.id,
          oldValues: before,
          newValues: { ...row, source: 'rule file import' },
        });
      } else if (p.action === 'unchanged') {
        idOf.set(p, p.existing!.id);
      }
    }

    // Order. With the file's order: its rules first, then the others as they were. Without it:
    // the new rules go on top in file order (a new rule is checked first, as on the Rules page).
    const created = planned.filter((p) => p.action === 'create').map((p) => idOf.get(p)!);
    const finalIds = useFileOrder ? [...ordered.map((p) => idOf.get(p)!), ...others.map((r) => r.id)] : [...created, ...oldIds];
    if (created.length > 0 || reordered) {
      const n = finalIds.length;
      for (let i = 0; i < n; i++) {
        await tx.db
          .update(transactionRules)
          .set({ priority: n - i })
          .where(and(eq(transactionRules.id, finalIds[i]), eq(transactionRules.companyId, tx.companyId)));
      }
      if (reordered) {
        await writeAudit(tx, {
          action: 'update',
          entityType: 'transaction_rule',
          entityId: finalIds[0] ?? tx.companyId,
          oldValues: { order: oldIds },
          newValues: { order: finalIds, source: 'rule file import' },
        });
      }
    }
    // One pass at the end: suggestions already pre-filled on waiting bank lines follow the rules as they are now.
    await refreshStaleSuggestions(tx);
  });
  return result;
}
